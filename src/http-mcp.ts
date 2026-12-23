/** @author Pjh */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, realpathSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { AgyAppAdapter } from './adapters/agy-app.ts'
import { AgyCliAdapter, type AgyCliAsyncError } from './adapters/agy-cli.ts'
import { readAgySessionTreeUsage, readAgyTranscriptUsage } from './adapters/agy-transcript.ts'
import { CodexAppServerAdapter, type CodexApprovalBridgeRequest, type CodexApprovalBridgeDecision } from './adapters/codex-app-server.ts'
import { WorkspaceManager, createWorkspaceLandingGate } from './workspace-manager.ts'
import { ForgeChannel, type DeliverResult, type ForgeStepRecord } from './forge-channel.ts'
import { collectCodexResult } from './codex-result.ts'
import { parseDeliveryProof, type DeliveryProof } from './delivery-ledger.ts'
import { readCodexRolloutUsage } from './adapters/codex-transcript.ts'
import {
  aggregateTokenUsage,
  EXECUTION_POOL_KEYS,
  isNoWorkspace,
  isPoolKey,
  isSameTokenUsage,
  NO_WORKSPACE_SCOPE,
  parseAccessMode,
  parseAgentRole,
  parseAmbiguousAttentionAction,
  parseAutoRouteDecisionMode,
  parseAutoRouteMode,
  parseExecutionPoolKey,
  parseGitDeliveryMode,
  parseOptionalReasoningEffort,
  parsePoolKey,
  parseReviewVerdict,
  parseTakeoverReviewConflictDecision,
  parseTokenUsage,
  POOL_KEYS,
  resolveEffectiveExecutionPool,
  resolveSurfaceAutoRoute,
  subtractTokenUsage,
  type AccessMode,
  type AdapterKind,
  type AutoRouteDecisionMode,
  type AutoRouteMode,
  type AutoRoutePolicy,
  type ChannelContext,
  type ControlAction,
  type ExecutionPoolKey,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type OutboxRecord,
  type PoolKey,
  type RateLimitEvidenceProvider,
  type ReasoningEffort,
  type ReviewReportPayload,
  type RouterSessionView,
  type TaskInput,
  type TicketStatus,
  type TicketSummaryView,
  type TicketView,
  type TokenUsageSummary,
  type WorkerAsyncEvent,
  type WorkerHandle,
} from './contracts.ts'
import { Domain, ReconcileError, type AmbiguousEventDoc, type DispatchSummary, type ReportInput } from './domain.ts'
import {
  createConsistencyBackup,
  inspectExistingSqliteStartupSha,
  listBackups,
  type BackupConfigFileInput,
  type BackupMetadata,
} from './backup.ts'
import { EventStreamServer, STREAM_EVENT_TYPES, type StreamEventType } from './event-stream.ts'
import { OutboxRelay, type AgyAppPushTransport, type DesktopNotificationEvent, type HeartbeatOutboxItem } from './outbox-relay.ts'
import { sanitizeCompactSummary } from './privacy-guard.ts'
import { renderPanelHtml } from './panel.ts'
import { SourcePoller, type SourcePollFetcher, type SourcePollerReport } from './source-poller.ts'
import {
  computeDaemonBuildInfo,
  ensurePaths,
  isLoopbackLsAddress,
  loadAutoRoutePolicyFile,
  loadOrCreateAdminToken,
  loadOrCreateAuthToken,
  resolvePaths,
  saveAgyAppEndpointInfo,
  saveAutoRoutePolicyFile,
  saveWorkerSessionsFile,
  type DaemonBuildInfo,
  type SuperAgentPaths,
} from './paths.ts'
import { defaultSettingsPath, loadHostRoutingSettings } from './settings.ts'
import { ingestLocalSource } from './local-source.ts'
import { decisionMemoryTool, callDecisionMemory } from './decision-memory.ts'
import { outboxWorkspace } from './store.ts'
import {
  applyTurnEnvelopeToToolArgs,
  ResidentRouter,
  RESIDENT_ROUTER_TOKEN_HEADER,
  type ResidentRouterContextSnapshot,
  type ResidentRouterHandler,
  type ResidentRouterTurnRequest,
  type TurnEnvelope,
} from './resident-router.ts'
import { getDeliveryAudit } from './delivery-audit.ts'
import { buildWorkbenchSystemTurn, takeOverWorkbenchForeground, type ProjectMapping, type WorkbenchIdentity } from './foreground-workbench.ts'
import {
  aggregateWatchdogTokenUsage,
  createWatchdogSemanticDiagnoseHook,
  detectSemanticSuspect,
  listRecentWatchdogDiagnoses,
  type SemanticModelInvoker,
} from './watchdog-semantic.ts'
import { getActiveWatchdogPolicy, IndependentWatchdog } from './independent-watchdog.ts'
import { Watchdog, type WatchdogOptions, type WatchdogReport } from './watchdog.ts'

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface RouterSession {
  readonly id: string
  readonly multiplexed: boolean
  readonly explicitClientSession: boolean
  readonly boundSurface?: PoolKey
  readonly requireOutboxAck?: boolean
  readonly workspaceBound: boolean
  readonly whenIdle?: boolean
  readonly residentRouter?: boolean
  channel?: ChannelContext
  defaultWorkspace?: string
  pendingClientSessionId?: string
  readonly sseClients: Set<ServerResponse>
}

type WaitWakeReason = 'settled' | 'attention' | 'blocked' | 'timeout' | 'empty' | 'cancelled' | 'daemon_stopping'

const ACTIVE_ROUTER_SESSION_TTL_MS = 5 * 60 * 1000
const INTERNAL_ROUTER_PROMPT_PREFIX = '你是 Super Agent 全局常驻轻量只读 Router。'

function isPollutedInternalRouterSessionRow(row: {
  readonly workspaceDir: string
  readonly title: string | null
}): boolean {
  if (row.workspaceDir.endsWith('/router-empty-cwd')) return true
  return typeof row.title === 'string' && row.title.trimStart().startsWith(INTERNAL_ROUTER_PROMPT_PREFIX)
}

interface WaitRegistration {
  readonly workspace?: string | undefined
  readonly ticketIds: readonly string[] | null
  readonly surface?: PoolKey
  readonly clientSessionId?: string
  readonly resolve: (result: Record<string, unknown>) => void
  readonly timer: ReturnType<typeof setTimeout>
  settled: boolean
}

interface WorkerTokenRecord {
  readonly tokenHash: string
  readonly tokenPath: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly generation: number
}

export type CoordinatorWatchdogOptions = Omit<
  WatchdogOptions,
  'domain' | 'adapters' | 'clock' | 'clockMs' | 'monotonicMs'
>

export interface CoordinatorServerOptions {
  readonly paths?: SuperAgentPaths
  readonly settings?: HostRoutingSettings
  readonly settingsPath?: string
  readonly port?: number
  readonly coalesceMs?: number
  readonly allowOrigins?: readonly string[]
  readonly adapters?: Partial<Record<AdapterKind, HostWorkerAdapter>>
  readonly panelHtmlProvider?: () => string
  readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  readonly clock?: () => string
  readonly clockMs?: () => number
  readonly monotonicMs?: () => number
  readonly watchdogIntervalMs?: number | null
  readonly watchdogOptions?: CoordinatorWatchdogOptions
  readonly rateLimitEvidence?: RateLimitEvidenceProvider
  readonly sourcePollFetcher?: SourcePollFetcher
  readonly notificationsEnabled?: boolean
  readonly desktopNotifier?: (event: DesktopNotificationEvent) => void
  readonly gitShaOverride?: string
  readonly forge?: Pick<ForgeChannel, 'deliver' | 'reconcileExistingDelivery'>
  readonly residentRouterHandler?: ResidentRouterHandler
  readonly residentRouterSoftTimeoutMs?: number
  readonly residentRouterHardTimeoutMs?: number
  readonly residentRouterAgyBin?: string
  readonly residentRouterCodexBin?: string
  readonly agyAppPushTransport?: AgyAppPushTransport
  readonly watchdogSemanticInvoker?: SemanticModelInvoker
}

const RECENT_OUTBOX_LIMIT = 20
const DEFAULT_WAIT_TIMEOUT_MS = 45_000
const MAX_WAIT_TIMEOUT_MS = 120_000

const ROUTER_TOOLS = [
  decisionMemoryTool,
  {
    name: 'sa_submit',
    description: '向 Coordinator 提交新工单并按来源入口分池拆单。指定单项复核时沿用 reviewRequired: true',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['message', 'tasks'],
      properties: {
        opId: { type: 'string' },
        workspace: {
          type: 'string',
          description: '目标工作目录路径；涉及改文件时必须传目标物理目录路径，无目录会话 "sa:no-workspace" 仅限 mode="live_read"',
        },
        repoCommonDir: { type: 'string' },
        message: { type: 'string' },
        surface: {
          type: 'string',
          enum: ['agy-app', 'agy-cli', 'codex-cli'],
          description: '发起端标识（未设置 x-super-agent-surface 头时必传）',
        },
        clientSessionId: { type: 'string' },
        eventRef: { type: 'string', description: '可选：关联的本机待评估事件引用（event:<id>）' },
        threads: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：建单并自动订阅的 Thread 列表（如 github:owner/repo#42、topic:auth），后续同 Thread 事件将 Fast Path 直通该 Worker',
        },
        tasks: {
          type: 'array',
          description: '待派发的子任务列表',
          items: {
            type: 'object',
            required: ['title', 'instructions'],
            properties: {
              key: { type: 'string', description: '可选批内依赖键（供同批其他任务 dependencies 引用）' },
              title: { type: 'string', description: '简短工作目标标题（动作+对象+预期结果，保留用户给定标题，禁止放入敏感正文或整段提示）' },
              instructions: { type: 'string', description: '交给 Worker 的完整执行要求' },
              mode: {
                type: 'string',
                enum: ['live_read', 'exclusive_exec', 'write'],
                description: '默认 live_read；无目录 sa:no-workspace 仅允许 live_read，改文件必须传具体物理目录 workspace 并设 write',
              },
              role: { type: 'string', enum: ['worker', 'reviewer'], description: '默认 worker' },
              dependencies: {
                type: 'array',
                items: { type: 'string' },
                description: '依赖的同批 key 或已有 ticketId',
              },
              targetPool: {
                type: 'string',
                enum: ['agy-cli', 'codex-cli'],
                description: '显式指定执行池（默认跟随入口所属体系；仅支持 agy-cli | codex-cli）',
              },
              model: { type: 'string', description: '可选：显式指定并锁定的模型' },
              provider: { type: 'string', description: '可选：指定模型提供方' },
              reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
              modelLocked: { type: 'boolean', description: '是否锁定指定模型禁止降级' },
              account: { type: 'string', description: '可选：指定账号标识用于配额冷却隔离' },
              allowSubagents: { type: 'boolean', description: '可选：仅当用户明确要求子代理或指定子 Agent 协作时设为 true，默认禁止' },
              isolateWorktree: { type: 'boolean', description: 'Git 写工单 worktree 隔离策略：省略时遇同仓并发占用自动隔离，true 强制隔离，false 禁止自动隔离并在冲突时排队' },
              gitDeliveryMode: {
                type: 'string',
                enum: ['local_only', 'push_pr', 'auto_merge_authorized'],
                description: 'Git 交付策略',
              },
              reviewRequired: { type: 'boolean', description: '是否在本地验收后绑定当前版本人工/独立复核' },
              reviewTargetTicketId: { type: 'string', description: '单项复核工单指向的目标工单 ID' },
              threads: {
                type: 'array',
                items: { type: 'string' },
                description: '可选：该子任务单独订阅的 Thread 列表（source:id）',
              },
            },
          },
        },
      },
    },
  },
  {
    name: 'sa_follow',
    description: '向已有工单追加补充要求或切换访问模式',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id', 'text'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        id: { type: 'string' },
        text: { type: 'string' },
        mode: { type: 'string', enum: ['live_read', 'exclusive_exec', 'write', 'read'] },
        reauthorize: { type: 'boolean', description: '超出原 Mandate 授权时为 true，保留原工单并重新 Eval 新建工单' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_subscribe',
    description: '为工单订阅或退订外部/话题 Thread（如 github:owner/repo#42、topic:auth），支持后续同 Thread 事件 Fast Path 直通 Worker',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action', 'thread'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        action: { type: 'string', enum: ['subscribe', 'unsubscribe'] },
        ticketId: { type: 'string', description: 'subscribe 时必传；unsubscribe 时可选（省略则退订该 Thread 下全部工单）' },
        thread: { type: 'string', description: 'Thread 标识（source:id 格式）' },
        contextOnly: { type: 'boolean', description: 'subscribe 时可选：仅作只读上下文订阅（默认 false）' },
        trackLifecycle: { type: 'boolean', description: 'subscribe 时可选：是否绑定生命周期跟踪（默认 true；false 为普通订阅）' },
        reason: { type: 'string', description: 'unsubscribe 时可选退订原因' },
      },
    },
  },
  {
    name: 'sa_status',
    description: '查询当前工作区与接入端（或全局 --all）的工单和并发池态势',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
        includeArchived: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_read',
    description: '按引用链分页读取 Event / Thread / Ticket / Assignment / Report / Evidence / Attention 详情',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['ref'],
      properties: {
        ref: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'sa_spawn_subtask',
    description: '在父工单作用域内派生权限单调收敛的子工单（Subagent / Agent Team）',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['parentTicketId', 'title', 'instructions'],
      properties: {
        opId: { type: 'string' },
        parentTicketId: { type: 'string' },
        title: { type: 'string' },
        instructions: { type: 'string' },
        mode: { type: 'string', enum: ['live_read', 'exclusive_exec', 'write'] },
        role: { type: 'string', enum: ['worker', 'reviewer'] },
        workspace: { type: 'string' },
        gitDeliveryMode: { type: 'string', enum: ['local_only', 'push_pr', 'auto_merge_authorized'] },
        isolateWorktree: { type: 'boolean' },
        reviewRequired: { type: 'boolean' },
        reviewTargetTicketId: { type: 'string' },
        targetPool: { type: 'string', enum: ['agy-cli', 'codex-cli'] },
        priority: { type: 'integer' },
        budgetTokens: { type: 'integer', minimum: 1 },
        complexity: { type: 'string', enum: ['simple', 'standard', 'complex'] },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        modelLocked: { type: 'boolean' },
        foregroundRevision: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'sa_control',
    description: '暂停、取消或恢复指定工单',
    annotations: { destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['id', 'action'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'cancel', 'resume'] },
        confirmNoActiveExecution: {
          type: 'boolean',
          description: '仅用于解除无句柄 needs_reconcile 占用（有外部句柄的未知执行须通过独立管理员 CLI 核销）',
        },
        reason: {
          type: 'string',
          description: '配合无句柄 confirmNoActiveExecution 使用的人工核实说明（写入核销审计）',
        },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_takeover',
    description: '主动接管工单、项目或执行池未完任务并迁移至当前入口所属执行体系',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        opId: { type: 'string' },
        id: { type: 'string' },
        ticketIds: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['ticket', 'project', 'pool'] },
        sourcePool: { type: 'string', enum: ['agy-cli', 'codex-cli'] },
        workspace: { type: 'string' },
        allowAllWorkspaces: { type: 'boolean' },
        foregroundRevision: { type: 'integer', minimum: 0 },
        newModel: { type: 'string' },
        newReasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        lockNewModel: { type: 'boolean' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_resolve_attention',
    description: '回复工单挂起的 Attention 提问或安全审批',
    annotations: { destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      required: ['attentionId'],
      properties: {
        opId: { type: 'string' },
        foregroundRevision: { type: 'integer', minimum: 0, description: '已接管时传 sa_status 返回的前台版本' },
        attentionId: { type: 'string' },
        allow: { type: 'boolean' },
        defer: { type: 'boolean', description: '仅用于多义事件：暂缓处理并保留待办' },
        scope: { type: 'string', enum: ['once'] },
        decision: { type: 'string', enum: ['reassign', 'keep_original', 'keep_paused'] },
        targetTicketId: { type: 'string', description: '多义事件路由时显式指定接手工单编号' },
        reply: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_diagnose',
    description: '只读调用独立 Watchdog 解释指定工单卡住原因与纠偏建议',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_wait',
    description: '阻塞等待指定工单收敛或触发 Attention（仅在用户明确要求同步等待时调用，常规异步派单严禁使用）',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ticketIds: { type: 'array', items: { type: 'string' } },
        timeoutMs: { type: 'integer', minimum: 100, maximum: MAX_WAIT_TIMEOUT_MS },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'sa_policy',
    description: '查询或更新本地三端 Auto-Route Policy 自动路由门控（不撤销既有运行中工单 Mandate）',
    _meta: { ui: { visibility: ['model', 'app'] } },
    inputSchema: {
      type: 'object',
      properties: {
        opId: { type: 'string' },
        action: { type: 'string', enum: ['get', 'set'] },
        defaultMode: { type: 'string', enum: ['auto-route', 'passthrough'] },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        mode: { type: 'string', enum: ['inherit', 'auto-route', 'passthrough'] },
        resetSurfaces: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_open_panel',
    description: '打开 Super Agent 实时分池队列与 Attention 交互面板',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: 'ui://super-agent/panel.html', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Super Agent' },
          { type: 'global', title: 'Super Agent' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        surface: { type: 'string', enum: ['agy-app', 'agy-cli', 'codex-cli'] },
        clientSessionId: { type: 'string' },
        all: { type: 'boolean' },
        focusAttentionId: { type: 'string' },
      },
    },
  },
] as const

const WORKER_TOOLS = [
  {
    name: 'sa_worker_progress',
    description: '向 Coordinator 上报当前执行代次的进展检查点或证据',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        checkpoint: { type: 'string' },
        evidence: {},
        tokenUsage: { type: 'object' },
      },
    },
  },
  {
    name: 'sa_worker_attention',
    description: '挂起当前执行轮并创建需要人类答复或审批的 Attention 阻塞项',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['kind', 'prompt'],
      properties: {
        kind: { type: 'string', enum: ['question', 'approval'] },
        prompt: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        dirtyWorktree: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sa_worker_report',
    description: '提交当前执行代次的结构化完工报告触发有序静默与门禁验收',
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['summary', 'accepted'],
      properties: {
        summary: { type: 'string' },
        accepted: { type: 'boolean' },
        requirementsVersion: { type: 'integer' },
        turnId: { type: 'string' },
        evidence: {},
        tokenUsage: { type: 'object' },
        reviewVerdict: {
          type: 'object',
          required: ['verdict', 'targetTicketId'],
          properties: {
            verdict: { type: 'string', enum: ['approved', 'changes_requested', 'rejected', 'inconclusive'] },
            targetTicketId: { type: 'string' },
            targetRequirementsVersion: { type: 'integer', minimum: 1 },
            targetArtifactDigest: { type: 'string' },
            summary: { type: 'string' },
          },
        },
      },
    },
  },
] as const

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'utf8')
  const b = Buffer.from(bHex, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function readBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1]!.trim() : null
}

function normalizeLocalOrigins(origins?: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>()
  if (!origins) return allowed
  for (const raw of origins) {
    const trimmed = raw.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`allowOrigins 包含非法 Origin: ${raw}`)
    }
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopback) {
      throw new Error(`allowOrigins 仅允许本机环回 Origin: ${raw}`)
    }
    allowed.add(parsed.origin)
  }
  return allowed
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        fail(new Error('请求体超过 4 MiB 上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('JSON 请求体解析失败'))
      }
    })
    req.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function rpcOk(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

function rpcErr(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value
}

function parseOptionalEffort(value: unknown): ReasoningEffort | undefined {
  return parseOptionalReasoningEffort(value)
}

function parseOptionalModel(value: unknown, field = 'newModel'): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim()) return value.trim()
  throw new Error(`${field} 必须为非空字符串`)
}

function parseOptionalNonNegativeInt(value: unknown, field = 'foregroundRevision'): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  throw new Error(`${field} 必须为非负整数`)
}

function compactTicketForRouter(ticket: TicketSummaryView) {
  return {
    id: ticket.id,
    coreId: ticket.coreId,
    surface: ticket.surface,
    ...(ticket.originSurface !== undefined ? { originSurface: ticket.originSurface } : {}),
    poolKey: ticket.poolKey,
    clientSessionId: ticket.clientSessionId,
    foregroundRevision: ticket.foregroundRevision ?? 0,
    workspace: ticket.workspace,
    repoCommonDir: ticket.repoCommonDir,
    isolateWorktree: ticket.isolateWorktree,
    title: ticket.title,
    role: ticket.role,
    mode: ticket.mode,
    gitDeliveryMode: ticket.gitDeliveryMode,
    status: ticket.status,
    requirementsVersion: ticket.requirementsVersion,
    assignmentId: ticket.assignmentId,
    generation: ticket.generation,
    threadId: ticket.threadId,
    holdsSlot: ticket.holdsSlot,
    dependencies: ticket.dependencies,
    waitReason: ticket.waitReason,
    ...(ticket.rateLimit ? { rateLimit: ticket.rateLimit } : {}),
    ...(ticket.queueReason !== undefined ? { queueReason: ticket.queueReason } : {}),
    ...(ticket.specifiedModel !== undefined ? { specifiedModel: ticket.specifiedModel } : {}),
    ...(ticket.specifiedReasoningEffort !== undefined ? { specifiedReasoningEffort: ticket.specifiedReasoningEffort } : {}),
    ...(ticket.modelLocked !== undefined ? { modelLocked: ticket.modelLocked } : {}),
    ...(ticket.requestedModel !== undefined ? { requestedModel: ticket.requestedModel } : {}),
    ...(ticket.selectedModel !== undefined ? { selectedModel: ticket.selectedModel } : {}),
    ...(ticket.resolvedModelId !== undefined ? { resolvedModelId: ticket.resolvedModelId } : {}),
    ...(ticket.hostModelName !== undefined ? { hostModelName: ticket.hostModelName } : {}),
    ...(ticket.confirmedModel !== undefined ? { confirmedModel: ticket.confirmedModel } : {}),
    ...(ticket.modelConfirmed !== undefined ? { modelConfirmed: ticket.modelConfirmed } : {}),
    ...(ticket.modelMismatch !== undefined ? { modelMismatch: ticket.modelMismatch } : {}),
    ...(ticket.modelUnconfirmed !== undefined ? { modelUnconfirmed: ticket.modelUnconfirmed } : {}),
    ...(ticket.modelEvidenceSource !== undefined ? { modelEvidenceSource: ticket.modelEvidenceSource } : {}),
    ...(ticket.modelEvidenceAt !== undefined ? { modelEvidenceAt: ticket.modelEvidenceAt } : {}),
    ...(ticket.acpVersion !== undefined ? { acpVersion: ticket.acpVersion } : {}),
    ...(ticket.modelEvidenceLogPath !== undefined ? { modelEvidenceLogPath: ticket.modelEvidenceLogPath } : {}),
    ...(ticket.runtimeModelConfirmed !== undefined ? { runtimeModelConfirmed: ticket.runtimeModelConfirmed } : {}),
    ...(ticket.runtimeConfirmedModel !== undefined ? { runtimeConfirmedModel: ticket.runtimeConfirmedModel } : {}),
    ...(ticket.requestedReasoningEffort !== undefined ? { requestedReasoningEffort: ticket.requestedReasoningEffort } : {}),
    ...(ticket.confirmedReasoningEffort !== undefined ? { confirmedReasoningEffort: ticket.confirmedReasoningEffort } : {}),
    ...(ticket.reasoningConfirmed !== undefined ? { reasoningConfirmed: ticket.reasoningConfirmed } : {}),
    ...(ticket.reasoningMismatch !== undefined ? { reasoningMismatch: ticket.reasoningMismatch } : {}),
    ...(ticket.reasoningEvidenceSource !== undefined ? { reasoningEvidenceSource: ticket.reasoningEvidenceSource } : {}),
    ...(ticket.orchestratorConfig !== undefined ? { orchestratorConfig: ticket.orchestratorConfig } : {}),
    ...(ticket.orchestratorProof !== undefined ? { orchestratorProof: ticket.orchestratorProof } : {}),
    ...(ticket.modelWarning !== undefined ? { modelWarning: ticket.modelWarning } : {}),
    ...(ticket.retryAt !== undefined ? { retryAt: ticket.retryAt } : {}),
    ...(ticket.retryAtKnown !== undefined ? { retryAtKnown: ticket.retryAtKnown } : {}),
    ...(ticket.account !== undefined ? { account: ticket.account } : {}),
    ...(ticket.priority !== undefined ? { priority: ticket.priority } : {}),
    ...(ticket.parentTicketId !== undefined ? { parentTicketId: ticket.parentTicketId } : {}),
    ...(ticket.childTicketIds !== undefined ? { childTicketIds: ticket.childTicketIds } : {}),
    ...(ticket.deliveryStage !== undefined ? { deliveryStage: ticket.deliveryStage } : {}),
    ...(ticket.reviewRequired ? { reviewRequired: true } : {}),
    ...(ticket.reviewStatus && ticket.reviewStatus !== 'not_required' ? { reviewStatus: ticket.reviewStatus } : {}),
    ...(ticket.childBlockers?.length ? { childBlockers: ticket.childBlockers } : {}),
    ...(ticket.verification ? { verification: ticket.verification } : {}),
    ...(ticket.stopState && ticket.stopState !== 'none' ? { stopState: ticket.stopState } : {}),
    ...(ticket.retainedServices?.length ? { retainedServices: ticket.retainedServices } : {}),
    ...(ticket.inputDeliveries?.length ? { inputDeliveries: ticket.inputDeliveries } : {}),
    ...(ticket.explicitPool ? { explicitPool: ticket.explicitPool } : {}),
    ...(ticket.migrationFrozen ? { migrationFrozen: true } : {}),
    summary: ticket.summary ? truncateText(ticket.summary, 300) : null,
    tokenUsage: ticket.tokenUsage,
    updatedAt: ticket.updatedAt,
    ref: ticket.ref,
    refs: ticket.refs,
  }
}

function compactOutboxForRouter(items: readonly OutboxRecord[], limit = 6) {
  return items.slice(-limit).map(item => ({
    id: item.id,
    kind: item.kind,
    ticketId: item.ticketId ?? null,
    status: item.status,
    immediate: item.immediate,
    text: truncateText(item.text, 260),
  }))
}

function assertNoRemovedReviewModeFields(obj: Record<string, unknown>): void {
  for (const field of ['autoReview', 'reviewerCount', 'maxReworkRounds'] as const) {
    if (Object.prototype.hasOwnProperty.call(obj, field) && obj[field] !== undefined) {
      throw new Error(`参数 ${field} 已移除：Super Agent 不再提供内置双审或多人审查模式`)
    }
  }
}

function parseTaskInputs(rawTasks: unknown): TaskInput[] {
  if (!Array.isArray(rawTasks)) throw new Error('tasks 必须为数组')
  return rawTasks.map(item => {
    const obj = asObj(item)
    const deps = Array.isArray(obj.dependencies)
      ? obj.dependencies.filter((d): d is string => typeof d === 'string')
      : undefined
    const targetPool = obj.targetPool !== undefined ? parseExecutionPoolKey(obj.targetPool, 'targetPool') : undefined
    if (obj.isolateWorktree !== undefined && typeof obj.isolateWorktree !== 'boolean') {
      throw new Error('isolateWorktree 必须为布尔值')
    }
    const mode: AccessMode | 'read' = obj.mode === 'read' ? 'read' : parseAccessMode(obj.mode ?? 'live_read')
    const role = obj.role === 'analysis' ? 'analysis' : parseAgentRole(obj.role ?? 'worker')
    const gitDeliveryMode = obj.gitDeliveryMode !== undefined ? parseGitDeliveryMode(obj.gitDeliveryMode) : undefined
    const threads = Array.isArray(obj.threads)
      ? obj.threads.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined
    const model = parseOptionalModel(obj.model, 'model')
    const provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : undefined
    const reasoningEffort = parseOptionalEffort(obj.reasoningEffort)
    const account = typeof obj.account === 'string' && obj.account.trim() ? obj.account.trim() : undefined
    const reviewTargetTicketIdRaw = obj.reviewTargetTicketId
    let reviewTargetTicketId: string | undefined
    if (reviewTargetTicketIdRaw !== undefined && reviewTargetTicketIdRaw !== null) {
      if (typeof reviewTargetTicketIdRaw !== 'string' || !/^T-\d+$/i.test(reviewTargetTicketIdRaw.trim())) {
        throw new Error('reviewTargetTicketId 必须为合法工单编号')
      }
      reviewTargetTicketId = reviewTargetTicketIdRaw.trim().toUpperCase()
    }
    assertNoRemovedReviewModeFields(obj)
    if (obj.allowSubagents !== undefined && typeof obj.allowSubagents !== 'boolean') {
      throw new Error('allowSubagents 必须为布尔值')
    }
    if (obj.reviewRequired !== undefined && typeof obj.reviewRequired !== 'boolean') {
      throw new Error('reviewRequired 必须为布尔值')
    }
    return {
      ...(typeof obj.key === 'string' ? { key: obj.key } : {}),
      title: typeof obj.title === 'string' ? obj.title : '',
      instructions: String(obj.instructions ?? ''),
      mode,
      role,
      ...(deps !== undefined ? { dependencies: deps } : {}),
      ...(targetPool !== undefined ? { targetPool } : {}),
      ...(obj.isolateWorktree !== undefined ? { isolateWorktree: obj.isolateWorktree } : {}),
      ...(gitDeliveryMode !== undefined ? { gitDeliveryMode } : {}),
      ...(threads !== undefined ? { threads } : {}),
      ...(typeof obj.priority === 'number' && Number.isFinite(obj.priority) ? { priority: obj.priority } : {}),
      ...(typeof obj.budgetTokens === 'number' && Number.isFinite(obj.budgetTokens) ? { budgetTokens: obj.budgetTokens } : {}),
      ...(obj.complexity === 'simple' || obj.complexity === 'standard' || obj.complexity === 'complex'
        ? { complexity: obj.complexity } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(typeof obj.modelLocked === 'boolean' ? { modelLocked: obj.modelLocked } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(obj.allowSubagents === true ? { allowSubagents: true } : {}),
      ...(obj.reviewRequired !== undefined ? { reviewRequired: obj.reviewRequired } : {}),
      ...(reviewTargetTicketId !== undefined ? { reviewTargetTicketId } : {}),
    }
  })
}

class AdminBackupAbortError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdminBackupAbortError'
  }
}

export class CoordinatorServer {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly watchdog: Watchdog
  readonly residentRouter: ResidentRouter
  readonly authToken: string
  readonly adminToken: string
  private readonly adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>
  private readonly manageLegacyAgyAppDrain: boolean
  private readonly legacyUsageCb?: (assignmentId: string, generation: number, usage: TokenUsageSummary) => void
  private readonly coalesceMs: number
  private readonly allowOrigins: ReadonlySet<string>
  private readonly panelHtmlProvider: () => string
  private readonly onTicketChanged?: (event: { type: string; data: unknown }) => void
  private readonly eventStream: EventStreamServer
  private readonly ownedCodexAdapter?: CodexAppServerAdapter
  private readonly sessions = new Map<string, RouterSession>()
  private readonly workerTokens = new Map<string, WorkerTokenRecord>()
  private readonly assignmentTokenIndex = new Map<string, string>()
  private readonly outboxRelay: OutboxRelay
  private readonly waitQueue = new Set<WaitRegistration>()
  private readonly transcriptPollAt = new Map<string, number>()
  private readonly directTurnSessions = new Set<string>()
  private readonly requestedPort?: number
  private readonly watchdogIntervalMs: number | null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private watchdogInFlight: Promise<WatchdogReport> | null = null
  private readonly sourcePoller: SourcePoller
  private sourcePollerTimer: ReturnType<typeof setInterval> | null = null
  private sourcePollerInFlight: Promise<SourcePollerReport> | null = null
  private readonly poolActiveDispatch = new Map<HostWorkerAdapter | PoolKey, Promise<DispatchSummary>>()
  private readonly poolQueuedDispatch = new Map<HostWorkerAdapter | PoolKey, Promise<DispatchSummary>>()
  private readonly deliveryDispatches = new Set<Promise<DispatchSummary>>()
  private readonly pendingVerifications = new Map<string, Promise<TicketView | undefined>>()
  private readonly controlDispatches = new Set<Promise<DispatchSummary>>()
  private readonly notifiedDesktopKeys = new Set<string>()
  private stopped = false
  private server: Server | null = null
  private boundPort = 0
  private ownsDaemonInfo = false
  private readonly buildInfo: DaemonBuildInfo
  private readonly clockFn: () => string

  constructor(options: CoordinatorServerOptions = {}) {
    this.paths = options.paths ?? resolvePaths()
    ensurePaths(this.paths)
    this.clockFn = options.clock ?? (() => new Date().toISOString())
    const computedBuildInfo = computeDaemonBuildInfo(ROUTER_TOOLS.map(t => t.name), this.clockFn())
    this.buildInfo = options.gitShaOverride?.trim()
      ? { ...computedBuildInfo, gitSha: options.gitShaOverride.trim() }
      : computedBuildInfo
    this.authToken = loadOrCreateAuthToken(this.paths.authTokenPath)
    this.adminToken = loadOrCreateAdminToken(this.paths.adminTokenPath, this.authToken)
    const settings = options.settings ?? loadHostRoutingSettings(options.settingsPath ?? defaultSettingsPath(this.paths.homeDir))
    if (options.adapters !== undefined) {
      this.manageLegacyAgyAppDrain = false
      this.adapters = { ...options.adapters }
    } else {
      const recordUsage = (assignmentId: string, generation: number, usage: TokenUsageSummary) => {
        const updated = this.domain.recordTokenUsage(assignmentId, generation, usage)
        if (updated) this.notifyChange('worker.usage', updated)
      }
      this.manageLegacyAgyAppDrain = true
      this.legacyUsageCb = recordUsage
      this.ownedCodexAdapter = new CodexAppServerAdapter({
        superAgentHome: this.paths.homeDir,
        codexSocketPath: this.paths.codexSockPath,
        authTokenPath: this.paths.authTokenPath,
        adminTokenPath: this.paths.adminTokenPath,
        onTokenUsage: recordUsage,
      })
      this.adapters = {
        'agy-cli': new AgyCliAdapter({ paths: this.paths, onTokenUsage: recordUsage }),
        'codex-app-server': this.ownedCodexAdapter,
      }
    }
    this.coalesceMs = options.coalesceMs ?? 2000
    this.allowOrigins = normalizeLocalOrigins(options.allowOrigins)
    this.panelHtmlProvider = options.panelHtmlProvider ?? renderPanelHtml
    this.onTicketChanged = options.onTicketChanged
    this.eventStream = new EventStreamServer({
      socketPath: this.paths.eventsSockPath,
      snapshotProvider: () => this.buildPanelStructuredContent({ all: true }),
      ...(options.clock ? { clock: options.clock } : {}),
    })
    this.requestedPort = options.port
    this.watchdogIntervalMs = options.watchdogIntervalMs === undefined ? 30_000 : options.watchdogIntervalMs

    const initialPort = options.port ?? settings.listenPort ?? 0
    const workspaces = new WorkspaceManager({paths:this.paths})
    const forge = options.forge ?? new ForgeChannel({settings, workspaceManager:workspaces})
    const currentGitSha = this.buildInfo.gitSha ?? 'unknown'
    const preOpenSqlite = inspectExistingSqliteStartupSha(this.paths.dbPath)
    if (preOpenSqlite.nonEmpty && preOpenSqlite.recordedGitSha !== currentGitSha) {
      createConsistencyBackup({
        backupsDir: this.paths.backupsDir,
        reason: 'upgrade',
        gitSha: currentGitSha,
        dbPath: this.paths.dbPath,
        configFiles: this.collectStateBackupConfigFiles(),
        now: this.clockFn,
      })
    }
    this.domain = new Domain({
      dbPath: this.paths.dbPath,
      settings,
      workspaces,
      agyBrainDirs: [
        join(this.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain'),
        join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
        join(homedir(), '.gemini', 'antigravity', 'brain'),
      ],
      rateLimitEvidence: options.rateLimitEvidence,
      landingGate: async ctx => {
        if (ctx.accessMode === 'live_read') return { passed: true, satisfied: ['只读任务无需工作区交付'] }
        const remote = ctx.gitDeliveryMode !== 'local_only' && !ctx.skipRemoteDelivery
        const deliveryKey = ctx.assignmentId + ':' + ctx.generation
        const existingResult = remote
          ? this.domain.store.getDoc<DeliverResult>('forge_result', deliveryKey)
          : undefined
        const existingRequested = remote
          ? this.domain.store.getDoc<{ readonly commit?: string; readonly ticketId?: string; readonly verificationEvidence?: readonly unknown[] }>('forge_requested', deliveryKey)
          : undefined
        const existingSteps = remote
          ? (this.domain.store.getDoc<readonly ForgeStepRecord[]>('forge_steps', deliveryKey) ?? [])
          : []
        if (
          remote
          && existingResult
          && existingResult.pushed
          && existingResult.prCreated
          && existingResult.prNumber
          && (ctx.gitDeliveryMode !== 'auto_merge_authorized' || existingResult.merged)
        ) {
          return {
            passed: true,
            verifiedCommit: existingResult.verifiedCommit ?? existingRequested?.commit,
            summary: existingResult.summary,
            evidence: [...(existingRequested?.verificationEvidence ?? []), existingResult],
          }
        }
        const requireClean = ctx.requireCleanWorktree ?? remote
        const verify = createWorkspaceLandingGate({ workspaceManager: workspaces, requireCleanWorktree: requireClean,
          verification: settings.verification, originalWorkspaceDir: this.domain.store.getTicketIndex(ctx.ticketId)?.workspaceDir })
        const current = () => {
          const row = this.domain.store.getTicketIndex(ctx.ticketId)
          if (!row || row.status !== 'verifying' || row.activeAssignmentId !== ctx.assignmentId || row.stopTarget
              || row.activeGeneration !== ctx.generation || row.requirementsVersion !== ctx.requirementsVersion
              || this.domain.isEventRetracted(row.eventId)
              || !this.domain.dependenciesCurrent(ctx.ticketId)) throw new Error('验收已过期或原事件已撤回，跳过远端交付')
          return row
        }
        const resumeFromRemoteEvidence = Boolean(remote && (existingRequested || existingSteps.length > 0))
        let checked: Awaited<ReturnType<typeof verify>>
        if (resumeFromRemoteEvidence) {
          const frozenCommit = existingRequested?.commit ?? existingSteps[0]?.targetCommit
          const ticketForCheck = current()
          if (ctx.accessMode !== 'write') return { passed: false, summary: '远端交付需要写入授权' }
          if (!frozenCommit) return { passed: false, needsReconcile: true, summary: '既有远端交付记录缺少验收提交，请核对', missing: ['缺少验收提交'] }
          checked = {
            passed: true,
            verifiedCommit: frozenCommit,
            evidence: existingRequested?.verificationEvidence ?? [],
          }
          try {
            const reconciled = await forge.reconcileExistingDelivery({
              workspaceDir: ctx.workspaceDir,
              gitDeliveryMode: ctx.gitDeliveryMode,
              expectedCommit: frozenCommit,
              ...(existingSteps.length > 0 ? { steps: existingSteps } : {}),
            })
            if (reconciled.found && reconciled.result) {
              this.domain.store.saveDoc('forge_result', deliveryKey, reconciled.result)
              return { passed: true, verifiedCommit: frozenCommit, summary: reconciled.result.summary, evidence: [...(checked.evidence ?? []), reconciled.result] }
            }
            if (reconciled.uncertain !== false) {
              const reason = reconciled.reason ?? '远端交付状态未确认，需人工核对后决定'
              return { passed: false, needsReconcile: true, summary: reason, missing: [reason] }
            }
            const nextSteps = [...existingSteps]
            const upsertStep = (rec: ForgeStepRecord) => {
              const idx = nextSteps.findIndex(s => s.step === rec.step && s.targetCommit === rec.targetCommit)
              if (idx >= 0) nextSteps[idx] = rec
              else nextSteps.push(rec)
              this.domain.store.saveDoc('forge_steps', deliveryKey, nextSteps)
            }
            if (reconciled.stage === 'pushed' || reconciled.stage === 'pr_created') {
              const insp = workspaces.inspectWorkspace(ctx.workspaceDir)
              upsertStep({
                step: 'push',
                status: 'done',
                repoCommonDir: insp.repoCommonDir,
                branchName: reconciled.branchName ?? '',
                baseBranch: reconciled.baseBranch ?? '',
                targetCommit: frozenCommit,
                opId: deliveryKey,
                gitDeliveryMode: ctx.gitDeliveryMode,
                startedAt: new Date().toISOString(),
                completedAt: new Date().toISOString(),
              })
            }
            if (reconciled.stage === 'pr_created' && reconciled.prNumber !== undefined) {
              const insp = workspaces.inspectWorkspace(ctx.workspaceDir)
              upsertStep({
                step: 'create_pr',
                status: 'done',
                repoCommonDir: insp.repoCommonDir,
                branchName: reconciled.branchName ?? '',
                baseBranch: reconciled.baseBranch ?? '',
                targetCommit: frozenCommit,
                opId: deliveryKey,
                gitDeliveryMode: ctx.gitDeliveryMode,
                prNumber: reconciled.prNumber,
                ...(reconciled.prUrl ? { prUrl: reconciled.prUrl } : {}),
                startedAt: new Date().toISOString(),
                completedAt: new Date().toISOString(),
              })
            }
            const result = await forge.deliver({
              workspaceDir: ctx.workspaceDir,
              title: ticketForCheck.title,
              gitDeliveryMode: ctx.gitDeliveryMode,
              body: ctx.summary,
              expectedCommit: frozenCommit,
              opId: deliveryKey,
              initialStepState: nextSteps,
              onStepStart: upsertStep,
              onStepDone: upsertStep,
              beforeMutation: () => {
                current()
                this.domain.store.saveDoc('forge_requested', deliveryKey, {
                  commit: frozenCommit,
                  ticketId: ticketForCheck.id,
                  verificationEvidence: checked.evidence ?? [],
                })
              },
            })
            this.domain.store.saveDoc('forge_result', deliveryKey, result)
            if (!result.pushed || !result.prCreated || !result.prNumber ||
                (ctx.gitDeliveryMode === 'auto_merge_authorized' && !result.merged)) {
              return { passed: false, needsReconcile: true, summary: '远端交付结果不完整，请核对', missing: ['远端交付结果不完整'] }
            }
            return { passed: true, verifiedCommit: frozenCommit, summary: result.summary, evidence: [...(checked.evidence ?? []), result] }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            return { passed: false, needsReconcile: true, summary: msg, missing: [msg] }
          }
        }
        checked = await verify(ctx)
        if (!checked.passed || !remote) return checked
        const combinedEvidence = [...ctx.evidence, ...(checked.evidence ?? [])]
        if (ctx.accessMode !== 'write' || !combinedEvidence.length) return {passed:false,summary:'远端交付需要写入授权和验收证据'}
        if (!checked.verifiedCommit) return {passed:false,summary:'缺少验收提交'}
        const ticket = current()
        try {
          const nextSteps = [...existingSteps]
          const upsertStep = (rec: ForgeStepRecord) => {
            const idx = nextSteps.findIndex(s => s.step === rec.step && s.targetCommit === rec.targetCommit)
            if (idx >= 0) nextSteps[idx] = rec
            else nextSteps.push(rec)
            this.domain.store.saveDoc('forge_steps', deliveryKey, nextSteps)
          }
          const result = await forge.deliver({
            workspaceDir: ctx.workspaceDir,
            title: ticket.title,
            gitDeliveryMode: ctx.gitDeliveryMode,
            body: ctx.summary,
            expectedCommit: checked.verifiedCommit,
            opId: deliveryKey,
            initialStepState: nextSteps,
            onStepStart: upsertStep,
            onStepDone: upsertStep,
            beforeMutation: () => {
              current()
              this.domain.store.saveDoc('forge_requested', deliveryKey, {
                commit: checked.verifiedCommit,
                ticketId: ticket.id,
                verificationEvidence: checked.evidence ?? [],
              })
            },
          })
          this.domain.store.saveDoc('forge_result', deliveryKey, result)
          if (!result.pushed || !result.prCreated || !result.prNumber ||
              (ctx.gitDeliveryMode === 'auto_merge_authorized' && !result.merged)) {
            return { passed: false, needsReconcile: true, summary: '远端交付结果不完整，请核对', missing: ['远端交付结果不完整'] }
          }
          return {passed:true, verifiedCommit: checked.verifiedCommit, summary:result.summary, evidence:[...(checked.evidence ?? []), result]}
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (this.domain.store.getDoc('forge_requested', deliveryKey)) {
            return { passed: false, needsReconcile: true, summary: msg, missing: [msg] }
          }
          return { passed: false, summary: msg }
        }
      },
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      workerMcpUrl: `http://127.0.0.1:${initialPort}/mcp/worker`,
      tokenDir: this.paths.workerTokenDir,
      onLaunchPrepared: ctx => this.issueWorkerToken(ctx),
      onWorkerHandleSaved: handle => this.syncWorkerSessionsMirror(handle),
      onGenerationEnded: (assignmentId, generation) => {
        this.domain.store.onAfterCommit(() => this.revokeWorkerToken(assignmentId, generation))
      },
    })
    if (this.paths.dbPath !== ':memory:') {
      this.domain.store.saveDoc('runtime_meta', 'startup_git_sha', {
        gitSha: currentGitSha,
        updatedAt: this.clockFn(),
      })
    }
    for (const adapter of Object.values(this.adapters)) {
      if (adapter) this.bindAgyCliVerifyingCheck(adapter)
    }
    this.watchdog = new Watchdog({
      domain: this.domain,
      adapters: this.adapters,
      policyResolver: () => getActiveWatchdogPolicy(this.paths),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.clockMs ? { clockMs: options.clockMs } : {}),
      ...(options.monotonicMs ? { monotonicMs: options.monotonicMs } : {}),
      ...(settings.diagnoseStalls ? {
        semanticProbe: (row, handle, wallMs) => detectSemanticSuspect({
          store: this.domain.store,
          paths: this.paths,
          hardTimeoutMs: getActiveWatchdogPolicy(this.paths).hardTimeoutMs,
        }, row, handle, wallMs),
        diagnose: createWatchdogSemanticDiagnoseHook({
          domain: this.domain,
          paths: this.paths,
          ...(options.watchdogSemanticInvoker ? { invoker: options.watchdogSemanticInvoker } : {}),
          ...(options.clock ? { clock: options.clock } : {}),
          ...(options.clockMs ? { clockMs: options.clockMs } : {}),
        }),
      } : {}),
      ...options.watchdogOptions,
    })
    this.syncLegacyAgyAppDrainAdapter()
    const notificationsEnabled = options.notificationsEnabled !== undefined
      ? options.notificationsEnabled
      : (options.desktopNotifier !== undefined ? true : this.requestedPort !== 0)
    this.outboxRelay = new OutboxRelay({
      store: this.domain.store,
      coalesceMs: this.coalesceMs,
      listSessions: () => this.sessions.values(),
      notificationsEnabled,
      agyAppEndpointPath: this.paths.agyAppEndpointPath,
      ...(options.agyAppPushTransport ? { agyAppPushTransport: options.agyAppPushTransport } : {}),
      ...(options.desktopNotifier ? { desktopNotifier: options.desktopNotifier } : {}),
    })
    this.sourcePoller = new SourcePoller({
      domain: this.domain,
      settings,
      ...(options.sourcePollFetcher ? { fetcher: options.sourcePollFetcher } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
    })
    const routerHost = settings.routerHost ?? 'agy-cli'
    const routerModel = settings.pools[routerHost].roles.router
    this.residentRouter = new ResidentRouter({
      paths: this.paths,
      domain: this.domain,
      routerHost,
      routerModel,
      routerModels: {
        'agy-cli': settings.pools['agy-cli'].roles.router,
        'codex-cli': settings.pools['codex-cli'].roles.router,
      },
      ...(options.residentRouterSoftTimeoutMs !== undefined ? { softTimeoutMs: options.residentRouterSoftTimeoutMs } : {}),
      ...(options.residentRouterHardTimeoutMs !== undefined ? { hardTimeoutMs: options.residentRouterHardTimeoutMs } : {}),
      ...(options.residentRouterHandler ? { handler: options.residentRouterHandler } : {}),
      ...(options.residentRouterAgyBin ? { agyBin: options.residentRouterAgyBin } : {}),
      ...(options.residentRouterCodexBin ? { codexBin: options.residentRouterCodexBin } : {}),
      getMcpUrl: () => (this.boundPort ? `http://127.0.0.1:${this.boundPort}/mcp` : ''),
      invokeTool: async (name, args, envelope) => await this.invokeToolForResidentRouter(name, args, envelope),
      registerWindow: req => this.registerWindowForRouterTurn(req),
      onWindowTurnSettled: (surface, clientSessionId) => this.markWindowRouterSessionIdle(surface, clientSessionId),
      onAfterFastPath: async info => {
        if (info.kind === 'control') await this.scheduleControls()
        else await this.scheduleDispatch()
        this.notifyChange('ticket.controlled', { kind: info.kind, ...(info.ticketId ? { ticketId: info.ticketId } : {}) })
      },
      onControlTicket: async req => {
        const existing = this.domain.store.getTicketIndex(req.id)
        let controlled: TicketView
        if (existing?.status === 'needs_reconcile') {
          if (req.action === 'pause') {
            controlled = this.domain.control({ opId: req.opId, id: req.id, action: 'pause' })
          } else if (req.action === 'resume') {
            controlled = await this.domain.reconcile({
              opId: req.opId,
              id: req.id,
              action: 'retry',
              adapters: this.adapters,
              confirmNoActiveExecution: false,
              adminAuthorized: false,
              ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
              actor: { surface: req.surface, clientSessionId: req.clientSessionId },
            })
          } else {
            const preRevision = this.domain.store.foregroundRevision(existing.id)
            try {
              controlled = await this.domain.reconcile({
                opId: req.opId,
                id: req.id,
                action: 'cancel',
                adapters: this.adapters,
                confirmNoActiveExecution: false,
                adminAuthorized: false,
                ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
                expectedChannel: { surface: req.surface, clientSessionId: req.clientSessionId },
                expectedWorkspace: req.workspace,
                actor: { surface: req.surface, clientSessionId: req.clientSessionId },
              })
            } catch (error) {
              if (
                error instanceof ReconcileError
                && (
                  error.code === 'active_execution'
                  || ((error.code === 'quiescence_unconfirmed' || error.code === 'quiescence_conflict') && existing.stopTarget !== 'cancelled')
                )
              ) {
                this.domain.control({
                  opId: `${req.opId}:cancel-intent`,
                  id: req.id,
                  action: 'cancel',
                  expectedState: {
                    surface: existing.surface,
                    clientSessionId: existing.clientSessionId,
                    workspaceDir: existing.workspaceDir,
                    foregroundRevision: preRevision,
                    activeAssignmentId: existing.activeAssignmentId,
                    activeGeneration: existing.activeGeneration,
                    status: 'needs_reconcile',
                  },
                })
                await this.scheduleControls()
                controlled = this.domain.get(req.id)!
              } else {
                throw error
              }
            }
          }
        } else {
          controlled = this.domain.control({ opId: req.opId, id: req.id, action: req.action })
        }
        const dispatch = req.action === 'resume' ? await this.scheduleDispatch() : await this.scheduleControls()
        this.notifyChange('ticket.controlled', { ticket: controlled, dispatch })
        return { status: controlled.status }
      },
      onTakeover: async req => {
        const batch = await this.domain.takeOverExecution({
          opId: req.opId,
          scope: 'ticket',
          ticketIds: [req.ticketId],
          targetSurface: req.surface,
          targetSessionId: req.clientSessionId,
          workspace: req.workspace,
          expectedRevision: req.expectedRevision,
        }, this.adapters)
        this.outboxRelay.releaseTransferred(batch.items.flatMap(item => item.movedOutboxIds ?? []))
        this.drainOutbox()
        const first = batch.items[0]
        return {
          outcome: first?.outcome ?? 'blocked',
          foregroundRevision: first?.foregroundRevision,
          reason: first?.reason,
        }
      },
      onResolveAttention: async req => {
        const respond = this.nativeRequests.get(req.attentionId)
        if (!respond && this.domain.store.getDoc('native_request', req.attentionId)
            && this.domain.store.getAttention(req.attentionId)?.status === 'pending') {
          this.domain.expireAttention(req.attentionId)
          throw new Error('原生审批请求已失效')
        }
        const resolved = this.domain.resolveAttention({
          native: !!respond,
          opId: req.opId,
          attentionId: req.attentionId,
          ...(req.allow !== undefined ? { allow: req.allow } : {}),
          ...(req.reply !== undefined ? { reply: req.reply } : {}),
          callerChannel: req.callerChannel,
          callerWorkspace: req.callerWorkspace,
          ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
        })
        respond?.({ allow: req.allow === true, ...(req.reply !== undefined ? { reply: req.reply } : {}) })
        const dispatch = await this.scheduleDispatch()
        this.notifyChange('attention.resolved', { ticket: this.domain.get(resolved.id) ?? resolved, dispatch })
        return { id: resolved.id }
      },
      onAsyncReply: (envelope, triggerId, reply, ticketId) => {
        if (envelope.kind !== 'window') return
        this.domain.store.enqueueOutbox({
          id: `router-async:${triggerId}`,
          channel: {
            source: `local:${envelope.surface}`,
            thread: envelope.clientSessionId,
            address: {
              surface: envelope.surface,
              clientSessionId: envelope.clientSessionId,
              workspace: envelope.workspace,
            },
          },
          kind: 'reply',
          ...(ticketId ? { ticketId } : {}),
          text: reply,
        }, true)
        this.drainOutbox()
        this.notifyChange('router.updated', { triggerId })
      },
    })
  }

  get eventSubscriberCount(): number {
    let sse = 0
    for (const s of this.sessions.values()) sse += s.sseClients.size
    return this.eventStream.clientCount + sse
  }

  hasLegacyAgyAppDrainChannel(): boolean {
    return Boolean(this.adapters['agy-app'])
  }

  syncLegacyAgyAppDrainAdapter(): void {
    if (!this.manageLegacyAgyAppDrain) return
    if (this.domain.hasInFlightLegacyAgyAppExecutions()) {
      if (!this.adapters['agy-app']) {
        this.adapters['agy-app'] = new AgyAppAdapter({ paths: this.paths, onTokenUsage: this.legacyUsageCb })
      }
      return
    }
    delete this.adapters['agy-app']
  }
  get port(): number { return this.boundPort }
  get mcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp` }
  get workerMcpUrl(): string { return `http://127.0.0.1:${this.boundPort}/mcp/worker` }

  private readonly nativeRequests = new Map<string, (decision: CodexApprovalBridgeDecision) => void>()
  private readonly attentionQueues = new Map<string, Promise<void>>()

  private requestCodexAttention(request: CodexApprovalBridgeRequest): Promise<CodexApprovalBridgeDecision> {
    const { ticketId, signal } = request
    const prior = this.attentionQueues.get(ticketId)
    let releaseQueue!: () => void
    const current = new Promise<void>(resolve => { releaseQueue = resolve })
    const chained = (prior ?? Promise.resolve()).then(() => current)
    this.attentionQueues.set(ticketId, chained)
    const run = async (): Promise<CodexApprovalBridgeDecision> => {
      if (prior) {
        await new Promise<void>(resolve => {
          const onAbort = () => resolve()
          signal?.addEventListener('abort', onAbort, { once: true })
          prior.then(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      try {
        return await this.requestCodexAttentionSerial(request)
      } finally {
        releaseQueue()
        if (this.attentionQueues.get(ticketId) === chained) {
          this.attentionQueues.delete(ticketId)
        }
      }
    }
    return run()
  }

  private requestCodexAttentionSerial(request: CodexApprovalBridgeRequest): Promise<CodexApprovalBridgeDecision> {
    const {ticketId, assignmentId, generation, threadId, turnId, kind, prompt, options, signal} = request
    const handle = this.domain.store.getWorkerHandle(assignmentId)
    if (this.stopped || signal?.aborted || !handle || handle.ticketId !== ticketId ||
        handle.hostSessionId !== threadId || handle.generation !== generation ||
        (handle.hostTurnId && turnId && handle.hostTurnId !== turnId) ||
        this.domain.store.getPendingAttentionForTicket(ticketId)) return Promise.resolve({allow:false})
    const record = this.domain.store.atomic(() => {
      const item = this.domain.raiseAttention({id:ticketId, assignmentId, generation, kind, prompt, options})
      this.domain.store.saveDoc('native_request', item.id, {threadId, turnId, requestId:request.requestId})
      return item
    })
    const response = new Promise<CodexApprovalBridgeDecision>(resolve => {
      const expire = () => {
        if (!this.nativeRequests.has(record.id)) return
        this.nativeRequests.delete(record.id)
        this.domain.expireAttention(record.id)
        resolve({allow:false})
        if (!this.stopped) this.notifyChange('attention.resolved', {ticket:this.domain.get(ticketId)})
      }
      signal?.addEventListener('abort', expire, {once:true})
      this.nativeRequests.set(record.id, decision => {
        signal?.removeEventListener('abort', expire)
        this.nativeRequests.delete(record.id)
        resolve(decision)
      })
    })
    this.drainOutbox()
    const attentionTicket = this.domain.get(ticketId)
    this.notifyChange('worker.attention', {...record, ticket:attentionTicket})
    this.notifyAttentionDesktop(record, attentionTicket)
    return response
  }

  private cancelPendingNativeRequestsForTicket(ticketId: string, knownIds?: readonly string[]): void {
    const ids = knownIds
      ?? this.domain.store.listAttentions(ticketId).filter(a => a.status === 'pending').map(a => a.id)
    for (const id of ids) {
      const resolver = this.nativeRequests.get(id)
      if (resolver) {
        resolver({ allow: false })
      }
    }
  }

  private notifyOnce(dedupeKey: string, title: string, subtitle: string, message: string): void {
    if (this.notifiedDesktopKeys.has(dedupeKey)) return
    this.notifiedDesktopKeys.add(dedupeKey)
    if (this.notifiedDesktopKeys.size > 2000) {
      const oldest = this.notifiedDesktopKeys.values().next().value
      if (oldest !== undefined) this.notifiedDesktopKeys.delete(oldest)
    }
    this.outboxRelay.notifyDesktop(title, subtitle, message)
  }

  private notifyTerminalDesktop(view: TicketView): void {
    if (view.status !== 'completed' && view.status !== 'failed' && view.status !== 'needs_reconcile') return
    if (view.status === 'completed') {
      if (view.role === 'watchdog' || view.role === 'router') return
      if (view.parentTicketId && view.role === 'reviewer') return
    }
    const dedupeKey = `terminal:${view.id}:${view.status}:${view.assignmentId ?? ''}:${view.generation}:${view.refs.report ?? ''}`
    const headline = view.status === 'completed'
      ? 'Super Agent 工作已完成'
      : view.status === 'failed'
        ? 'Super Agent 工作失败需关注'
        : 'Super Agent 工作需人工核对'
    const subtitle = truncateText(view.title || view.id, 60)
    const fallback = view.status === 'completed' ? '已完成验收' : view.status === 'failed' ? '执行失败' : '需要人工核对'
    const body = sanitizeCompactSummary(view.summary ?? view.waitReason ?? fallback, 120) || fallback
    this.notifyOnce(dedupeKey, headline, subtitle, body)
  }

  private notifyAttentionDesktop(
    record: { readonly id: string; readonly ticketId: string; readonly kind: string; readonly prompt: string },
    ticket?: TicketSummaryView,
  ): void {
    const dedupeKey = `attention:${record.id}`
    const kindLabel = record.kind === 'approval' ? '待审批' : record.kind === 'takeover_review_conflict' ? '待确认改派' : '待答复'
    const subtitle = `${truncateText(ticket?.title || record.ticketId, 52)} · ${kindLabel}`
    const body = sanitizeCompactSummary(record.prompt, 120) || '需要你的确认'
    this.notifyOnce(dedupeKey, 'Super Agent 需要你决定', subtitle, body)
  }

  private notifyPendingAttentions(ticketIds?: Iterable<string>): void {
    const filter = ticketIds ? new Set(ticketIds) : undefined
    for (const att of this.domain.store.listPendingAttentions()) {
      if (filter && !filter.has(att.ticketId)) continue
      this.notifyAttentionDesktop(att, this.domain.get(att.ticketId))
    }
  }

  private bindAgyCliVerifyingCheck(adapter: HostWorkerAdapter): void {
    if (adapter instanceof CodexAppServerAdapter && !adapter.hasExplicitAttentionBridge()) {
      adapter.setAttentionBridge(request => this.requestCodexAttention(request))
    }
    if (adapter instanceof AgyCliAdapter && !adapter.hasExplicitAttentionBridge()) {
      adapter.setAttentionBridge(request => {
        const handle = this.domain.store.getWorkerHandle(request.assignmentId)
        return this.requestCodexAttention({
          method: 'item/commandExecution/requestApproval',
          requestId: `agy-${request.assignmentId}-${request.generation}-${Date.now()}`,
          ticketId: request.ticketId,
          assignmentId: request.assignmentId,
          generation: request.generation,
          threadId: handle?.hostSessionId ?? '',
          turnId: handle?.hostTurnId ?? '',
          itemId: '',
          rawParams: {},
          kind: request.kind,
          prompt: request.prompt,
          options: request.options ?? [],
        })
      })
    }
    const check = (assignmentId: string) => {
      const h = this.domain.store.getWorkerHandle(assignmentId)
      const t = h ? this.domain.store.getTicketIndex(h.ticketId) : undefined
      return t?.status === 'verifying' && t.activeAssignmentId === assignmentId
    }
    if ((adapter instanceof AgyCliAdapter || adapter instanceof CodexAppServerAdapter) && !adapter.hasExplicitVerifyingCheck()) {
      adapter.setVerifyingCheck(check)
    }
    if (adapter instanceof AgyCliAdapter && !adapter.hasExplicitAsyncErrorCallback()) {
      adapter.setAsyncErrorCallback(info => {
        void this.handleAdapterAsyncError(adapter, info)
      })
    }
    if (typeof adapter.setAsyncEventCallback === 'function') {
      adapter.setAsyncEventCallback(event => {
        void this.handleWorkerAsyncEvent(adapter, event).catch(error => {
          if (!this.stopped) this.notifyChange('ticket.controlled', { error: String(error) })
        })
      })
    }
    if (
      (adapter instanceof AgyCliAdapter || adapter instanceof AgyAppAdapter || adapter instanceof CodexAppServerAdapter)
      && !adapter.hasExplicitTokenUsageCallback()
    ) {
      adapter.setTokenUsageCallback((assignmentId, generation, usage) => {
        if (this.stopped) return
        try {
          const updated = this.domain.recordTokenUsage(assignmentId, generation, usage)
          if (updated && !this.stopped) this.notifyChange('worker.usage', updated)
        } catch (error) {
          if (!this.stopped) throw error
        }
      })
    }
  }

  private matchesAsyncIdentity(
    adapter: HostWorkerAdapter,
    info: { ticketId: string; assignmentId: string; generation: number },
    opts?: { readonly allowWaiting?: boolean },
  ): boolean {
    const row = this.domain.store.getTicketIndex(info.ticketId)
    const handle = this.domain.store.getWorkerHandle(info.assignmentId)
    const statusOk = row?.status === 'running' || (opts?.allowWaiting === true && row?.status === 'waiting')
    return !!row
      && statusOk
      && row.activeAssignmentId === info.assignmentId
      && row.activeGeneration === info.generation
      && !!handle
      && handle.generation === info.generation
      && handle.ticketId === info.ticketId
      && handle.adapter === adapter.adapter
  }

  private async handleWorkerAsyncEvent(adapter: HostWorkerAdapter, event: WorkerAsyncEvent): Promise<void> {
    const allowWaiting = event.kind !== 'idle'
    if (this.stopped || !this.matchesAsyncIdentity(adapter, event, { allowWaiting })) return
    if (event.kind === 'idle') {
      const dispatch = await this.domain.dispatchDeliveries(this.adapters)
      if (!this.stopped) {
        this.drainOutbox()
        if (dispatch.delivered.length || dispatch.stopped.length || dispatch.errors.length) {
          this.notifyChange('dispatch.tick', dispatch)
        }
      }
      if (dispatch.delivered.includes(event.ticketId) || !this.matchesAsyncIdentity(adapter, event)) {
        void this.scheduleDispatch()
        return
      }
      await this.checkPendingResults()
      if (!this.matchesAsyncIdentity(adapter, event)) {
        return
      }
      const idleHandle = this.domain.store.getWorkerHandle(event.assignmentId)
      if (!idleHandle || typeof adapter.tryRecoverPrematureIdle !== 'function') {
        return
      }
      const recovery = adapter.tryRecoverPrematureIdle(idleHandle)
      if (recovery.recovered) {
        return
      }
      await adapter.requestStop(idleHandle, 'premature_idle_unreported').catch(() => {})
      const idleQuiescence = await (adapter.confirmQuiescence(idleHandle))
        .catch(error => ({ quiescent: false, unknown: true, reason: String(error) }))
      if (this.stopped || !this.matchesAsyncIdentity(adapter, event)) return
      const observedIdleFailure: WorkerAsyncEvent = idleQuiescence.quiescent
        ? {
            ticketId: event.ticketId,
            assignmentId: event.assignmentId,
            generation: event.generation,
            kind: 'error',
            message: recovery.reason,
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          }
        : {
            ticketId: event.ticketId,
            assignmentId: event.assignmentId,
            generation: event.generation,
            kind: 'timeout',
            message: recovery.reason + '；无法确认整个执行进程组已静默：' + (idleQuiescence.reason ?? '状态未知'),
            ...(event.stopReason ? { stopReason: event.stopReason } : {}),
          }
      const idleUpdated = this.domain.observeWorkerEvent(observedIdleFailure)
      if (idleUpdated) {
        this.drainOutbox()
        this.notifyChange('ticket.controlled', { ticket: idleUpdated })
        this.notifyTerminalDesktop(idleUpdated)
      }
      return
    }
    if (event.kind === 'rate_limit') {
      await this.finishObservedRateLimit(adapter, event)
      return
    }
    const handle = this.domain.store.getWorkerHandle(event.assignmentId)
    if (!handle) return
    if (event.kind !== 'exit') {
      await adapter.requestStop(handle, 'worker_async_' + event.kind).catch(() => {})
    }
    const quiescence = await (adapter.probeQuiescenceOnce?.(handle) ?? adapter.confirmQuiescence(handle))
      .catch(error => ({ quiescent: false, unknown: true, reason: String(error) }))
    if (this.stopped) return
    const observed = quiescence.quiescent
      ? event
      : {
          ...event,
          kind: 'timeout' as const,
          message: event.message + '；无法确认整个执行进程组已静默：' + (quiescence.reason ?? '状态未知'),
        }
    const prePendingAttIds = this.domain.store.listAttentions(event.ticketId)
      .filter(a => a.status === 'pending')
      .map(a => a.id)
    const updated = this.domain.observeWorkerEvent(observed)
    if (updated) {
      this.cancelPendingNativeRequestsForTicket(event.ticketId, prePendingAttIds)
      this.drainOutbox()
      this.notifyChange('ticket.controlled', { ticket: updated })
      this.notifyTerminalDesktop(updated)
    }
  }

  private async finishObservedRateLimit(
    adapter: HostWorkerAdapter,
    info: {
      ticketId: string
      assignmentId: string
      generation: number
      message: string
      retryAfterMs?: number | null
      model?: string | null
      account?: string | null
    },
  ): Promise<void> {
    if (!this.matchesAsyncIdentity(adapter, info)) return
    const handle = this.domain.store.getWorkerHandle(info.assignmentId)
    if (!handle) return
    const limit = this.domain.recordRateLimit(info.ticketId, info.assignmentId, info.generation, {
      retryAfterMs: info.retryAfterMs,
      model: info.model,
      account: info.account,
      message: info.message,
    })
    if (!limit) return
    await adapter.requestStop(handle, 'rate_limited_429').catch(() => {})
    const q = await adapter.confirmQuiescence(handle).catch(error => ({
      quiescent: false, unknown: true, reason: String(error),
    }))
    if (this.stopped) return
    this.domain.finishRateLimit(limit, q, info.message)
    const afterRateLimit = this.domain.get(info.ticketId)
    this.drainOutbox()
    this.notifyChange('ticket.controlled', { ticket: afterRateLimit })
    if (afterRateLimit) this.notifyTerminalDesktop(afterRateLimit)
  }

  private async handleAdapterAsyncError(adapter: HostWorkerAdapter, info: AgyCliAsyncError): Promise<void> {
    if (this.stopped) return
    if (info.isRateLimit429 === true) {
      await this.finishObservedRateLimit(adapter, info)
      return
    }
    if (!this.matchesAsyncIdentity(adapter, info)) return
    const updated = this.domain.observeWorkerEvent({
      ticketId: info.ticketId,
      assignmentId: info.assignmentId,
      generation: info.generation,
      kind: 'error',
      message: info.message,
    })
    if (updated) {
      this.drainOutbox()
      this.notifyChange('ticket.controlled', { ticket: updated })
      this.notifyTerminalDesktop(updated)
    }
  }

  registerAdapter(kind: AdapterKind, adapter: HostWorkerAdapter): void {
    this.bindAgyCliVerifyingCheck(adapter)
    this.adapters[kind] = adapter
  }

  async waitForPendingVerifications(): Promise<void> {
    while (this.pendingVerifications.size > 0) {
      await Promise.allSettled(this.pendingVerifications.values())
    }
  }

  private restoreActiveWorkerTokens(): void {
    const keepFiles = new Set<string>()
    const activeStatuses = new Set(['launching', 'running', 'waiting', 'verifying'])
    for (const row of this.domain.store.listTicketIndices()) {
      if (!activeStatuses.has(row.status) || !row.activeAssignmentId || row.activeGeneration <= 0) {
        continue
      }
      const expectedPath = this.domain.workerTokenPathFor(row.id, row.activeAssignmentId, row.activeGeneration)
      if (!existsSync(expectedPath)) continue
      const rawToken = readFileSync(expectedPath, 'utf8').trim()
      if (!rawToken) continue
      const tokenHash = sha256Hex(rawToken)
      this.workerTokens.set(tokenHash, {
        tokenHash,
        tokenPath: expectedPath,
        ticketId: row.id,
        assignmentId: row.activeAssignmentId,
        generation: row.activeGeneration,
      })
      this.assignmentTokenIndex.set(this.assignmentKey(row.activeAssignmentId, row.activeGeneration), tokenHash)
      keepFiles.add(basename(expectedPath))
    }
    for (const entry of readdirSync(this.paths.workerTokenDir)) {
      if (!entry.endsWith('.token') || keepFiles.has(entry)) continue
      try { unlinkSync(join(this.paths.workerTokenDir, entry)) } catch {}
    }
  }

  private assignmentKey(assignmentId: string, generation: number): string {
    return `${assignmentId}:${generation}`
  }

  private issueWorkerToken(ctx: LaunchContext): void {
    this.revokeWorkerToken(ctx.assignmentId, ctx.generation)
    const rawToken = randomBytes(24).toString('hex')
    const tokenHash = sha256Hex(rawToken)
    mkdirSync(dirname(ctx.workerTokenPath), { recursive: true, mode: 0o700 })
    writeFileSync(ctx.workerTokenPath, `${rawToken}\n`, { mode: 0o600 })
    chmodSync(ctx.workerTokenPath, 0o600)
    const record: WorkerTokenRecord = {
      tokenHash,
      tokenPath: ctx.workerTokenPath,
      ticketId: ctx.ticketId,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
    }
    this.workerTokens.set(tokenHash, record)
    this.assignmentTokenIndex.set(this.assignmentKey(ctx.assignmentId, ctx.generation), tokenHash)
  }

  private collectStateBackupConfigFiles(): BackupConfigFileInput[] {
    const files: BackupConfigFileInput[] = []
    if (existsSync(this.paths.autoRoutePolicyPath)) {
      files.push({ name: 'auto-route-policy.json', sourcePath: this.paths.autoRoutePolicyPath })
    }
    return files
  }

  private createStateBackup(reason: string): BackupMetadata {
    return createConsistencyBackup({
      backupsDir: this.paths.backupsDir,
      reason,
      gitSha: this.buildInfo.gitSha ?? 'unknown',
      db: this.domain.db,
      configFiles: this.collectStateBackupConfigFiles(),
      now: this.clockFn,
    })
  }

  private applyAutoRoutePolicyPatch(patch: {
    defaultMode?: AutoRouteDecisionMode
    surface?: PoolKey
    mode?: AutoRouteMode
    resetSurfaces?: boolean
  }): { readonly policy: AutoRoutePolicy; readonly backup: BackupMetadata } {
    const backup = this.createStateBackup('policy-change')
    const next = this.domain.setAutoRoutePolicy(patch)
    this.syncAutoRoutePolicyMirror()
    this.notifyChange('policy.updated', { policy: next })
    return { policy: next, backup }
  }

  private revokeWorkerToken(assignmentId: string, generation: number): void {
    const keyStr = this.assignmentKey(assignmentId, generation)
    const tokenHash = this.assignmentTokenIndex.get(keyStr)
    const record = tokenHash ? this.workerTokens.get(tokenHash) : undefined
    if (tokenHash) {
      this.workerTokens.delete(tokenHash)
      this.assignmentTokenIndex.delete(keyStr)
    }
    if (record) {
      try { unlinkSync(record.tokenPath) } catch {}
    }
    const suffix = `-${assignmentId}-g${generation}.token`
    if (existsSync(this.paths.workerTokenDir)) {
      for (const entry of readdirSync(this.paths.workerTokenDir)) {
        if (!entry.endsWith(suffix)) continue
        const ticketPart = entry.slice(0, entry.length - suffix.length)
        if (!/^T-\d+$/.test(ticketPart)) continue
        try { unlinkSync(join(this.paths.workerTokenDir, entry)) } catch {}
      }
    }
  }

  private resolveActiveWorkerToken(rawToken: string | null): WorkerTokenRecord | null {
    if (!rawToken) return null
    const tokenHash = sha256Hex(rawToken)
    const record = this.workerTokens.get(tokenHash)
    if (!record) return null
    const ticket = this.domain.store.getTicketIndex(record.ticketId)
    const active = ticket !== undefined
      && ticket.activeAssignmentId === record.assignmentId
      && ticket.activeGeneration === record.generation
      && ['launching', 'running', 'waiting', 'verifying'].includes(ticket.status)
    if (!active) {
      this.revokeWorkerToken(record.assignmentId, record.generation)
      return null
    }
    return record
  }

  private acquireDaemonLock(): void {
    const placeholder = JSON.stringify({
      pid: process.pid,
      port: 0,
      startedAt: new Date().toISOString(),
      socketDir: this.paths.socketDir,
    }, null, 2)

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(this.paths.daemonInfoPath, placeholder, { flag: 'wx', mode: 0o600 })
        chmodSync(this.paths.daemonInfoPath, 0o600)
        this.ownsDaemonInfo = true
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        let existingPid = 0
        let existingPort = 0
        try {
          const parsed = asObj(JSON.parse(readFileSync(this.paths.daemonInfoPath, 'utf8')))
          existingPid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid ?? 0)
          existingPort = typeof parsed.port === 'number' ? parsed.port : Number(parsed.port ?? 0)
        } catch {
          existingPid = 0
        }
        if (isPidAlive(existingPid)) {
          throw new Error(`Coordinator 守护进程已在运行 (pid=${existingPid}, port=${existingPort})，拒绝重复启动`)
        }
        try { unlinkSync(this.paths.daemonInfoPath) } catch {}
      }
    }
    throw new Error(`无法获取 Coordinator 单例锁: ${this.paths.daemonInfoPath}`)
  }

  private writeDaemonInfo(port: number): void {
    const tmpPath = `${this.paths.daemonInfoPath}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmpPath, JSON.stringify({
      pid: process.pid,
      port,
      startedAt: this.buildInfo.startedAt,
      socketDir: this.paths.socketDir,
      buildInfo: this.buildInfo,
    }, null, 2), { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, this.paths.daemonInfoPath)
  }

  private syncAutoRoutePolicyMirror(): AutoRoutePolicy {
    const policy = this.domain.getAutoRoutePolicy()
    try {
      saveAutoRoutePolicyFile(this.paths.autoRoutePolicyPath, policy)
    } catch {}
    return policy
  }

  private reconcileAutoRoutePolicyFromDisk(): AutoRoutePolicy {
    const dbPolicy = this.domain.getAutoRoutePolicy()
    const diskPolicy = loadAutoRoutePolicyFile(this.paths.autoRoutePolicyPath)
    if (
      existsSync(this.paths.autoRoutePolicyPath)
      && (diskPolicy.version > dbPolicy.version || diskPolicy.updatedAt > dbPolicy.updatedAt)
    ) {
      this.createStateBackup('policy-change')
      let current = this.domain.setAutoRoutePolicy({
        defaultMode: diskPolicy.defaultMode,
        resetSurfaces: true,
      })
      for (const s of POOL_KEYS) {
        if (diskPolicy.surfaces[s] !== 'inherit') {
          current = this.domain.setAutoRoutePolicy({ surface: s, mode: diskPolicy.surfaces[s] })
        }
      }
      saveAutoRoutePolicyFile(this.paths.autoRoutePolicyPath, current)
      return current
    }
    saveAutoRoutePolicyFile(this.paths.autoRoutePolicyPath, dbPolicy)
    return dbPolicy
  }

  private syncWorkerSessionsMirror(newHandle?: WorkerHandle): void {
    try {
      const ids = this.domain.store.listAllWorkerHostSessionIds(5000)
      saveWorkerSessionsFile(this.paths.workerSessionsPath, ids)
      if (newHandle?.hostSessionId) {
        const claimPath = join(this.paths.workerClaimsDir, `${sha256Hex(newHandle.hostSessionId)}.json`)
        if (existsSync(claimPath)) {
          try { unlinkSync(claimPath) } catch {}
        }
      }
    } catch {}
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort
    this.acquireDaemonLock()
    const targetPort = this.requestedPort ?? this.domain.getSettings().listenPort ?? 0
    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(targetPort, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('无法获取 Coordinator HTTP 监听端口')
      this.server = server
      this.boundPort = addr.port
      this.domain.setWorkerEndpoint(`http://127.0.0.1:${this.boundPort}/mcp/worker`)
      this.writeDaemonInfo(this.boundPort)
      this.reconcileAutoRoutePolicyFromDisk()
      this.syncWorkerSessionsMirror()
      await this.eventStream.start()
      this.stopped = false
      this.syncLegacyAgyAppDrainAdapter()
      await this.domain.reconcileStartup(this.adapters)
      this.residentRouter.reconcileStartup()
      this.reconcileStaleActiveRouterSessions({ startup: true })
      this.syncLegacyAgyAppDrainAdapter()
      if (this.domain.store.listTicketIndices({status:'queued'}).length || this.domain.hasPendingReconcileWork()) this.scheduleDispatch()
      for (const item of this.domain.store.listPendingAttentions()) {
        if (this.domain.store.getDoc('native_request',item.id)) this.domain.expireAttention(item.id)
      }
      this.restoreActiveWorkerTokens()
      this.syncWorkerSessionsMirror()
      if (this.watchdogIntervalMs !== null && this.watchdogIntervalMs > 0) {
        this.watchdogTimer = setInterval(() => {
          void this.runWatchdogTick().catch(() => {})
        }, this.watchdogIntervalMs)
        this.watchdogTimer.unref?.()
      }
      const sourcesCfg = this.domain.getSettings().sources
      if (sourcesCfg?.enabled && sourcesCfg.targets.some(t => t.enabled !== false)) {
        const pollMs = Math.max(5_000, sourcesCfg.intervalMs ?? 60_000)
        this.sourcePollerTimer = setInterval(() => {
          void this.runSourcePollOnce().catch(() => {})
        }, pollMs)
        this.sourcePollerTimer.unref?.()
      }
      return this.boundPort
    } catch (error) {
      await this.eventStream.stop()
      if (this.server) {
        const active = this.server
        this.server = null
        const closed = new Promise<void>(resolve => active.close(() => resolve()))
        active.closeAllConnections?.()
        await closed
      } else {
        try { server.close() } catch {}
      }
      if (this.ownsDaemonInfo) {
        this.ownsDaemonInfo = false
        try { unlinkSync(this.paths.daemonInfoPath) } catch {}
      }
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const [id, finish] of this.nativeRequests) {
      finish({allow:false})
      this.domain.expireAttention(id)
    }
    this.wakeAllWaiters('daemon_stopping')
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
    if (this.sourcePollerTimer) {
      clearInterval(this.sourcePollerTimer)
      this.sourcePollerTimer = null
    }
    await this.waitForPendingVerifications()
    const drainTasks = [
      ...this.controlDispatches,
      ...this.deliveryDispatches,
      ...this.poolActiveDispatch.values(),
      ...this.poolQueuedDispatch.values(),
    ]
    if (drainTasks.length) {
      await Promise.race([
        Promise.allSettled(drainTasks),
        new Promise<void>(resolve => setTimeout(resolve, 2_000).unref()),
      ])
    }
    if (this.watchdogInFlight) {
      try { await this.watchdogInFlight } catch {}
    }
    if (this.sourcePollerInFlight) {
      try { await this.sourcePollerInFlight } catch {}
    }
    await this.residentRouter.close()
    this.outboxRelay.stop()
    for (const adapter of Object.values(this.adapters)) {
      if (adapter instanceof AgyCliAdapter) adapter.close()
    }
    for (const session of this.sessions.values()) {
      for (const sse of session.sseClients) {
        try { sse.end() } catch {}
      }
      session.sseClients.clear()
    }
    this.sessions.clear()
    this.workerTokens.clear()
    this.assignmentTokenIndex.clear()
    await this.eventStream.stop()
    if (this.server) {
      const s = this.server
      this.server = null
      const closed = new Promise<void>(resolve => s.close(() => resolve()))
      s.closeAllConnections?.()
      await closed
    }
    if (this.ownsDaemonInfo) {
      this.ownsDaemonInfo = false
      try { unlinkSync(this.paths.daemonInfoPath) } catch {}
    }
    if (this.watchdogInFlight) {
      try { await this.watchdogInFlight } catch {}
    }
    await this.ownedCodexAdapter?.close()
    this.domain.close()
  }

  private notifyChange(type: string, data: unknown): void {
    this.evaluateWaiters()
    if ((STREAM_EVENT_TYPES as readonly string[]).includes(type)) {
      if (this.eventStream.clientCount > 0) {
        const base = typeof data === 'object' && data !== null && !Array.isArray(data) ? data : { value: data }
        const allTickets = this.domain.listSummaries({ all: true })
        const resync = ['dispatch.tick', 'worker.report', 'ticket.controlled', 'ticket.submitted', 'watchdog.tick'].includes(type)
          ? {tickets: allTickets} : {}
        const routerData = this.buildRouterSessionsSnapshot(allTickets)
        const watchdogTokenUsage = routerData.watchdogTokenUsage
        const recentWatchdogDiagnoses = listRecentWatchdogDiagnoses(this.domain.store, 10)
        this.eventStream.publish(type as StreamEventType, {
          ...base,
          ...resync,
          policy: this.domain.getAutoRoutePolicy(),
          routerSessions: routerData.allRouterSessions,
          routerSelfTokenUsage: routerData.routerSelfTokenUsage,
          workerPoolTokenUsage: routerData.workerPoolTokenUsage,
          totalTokenUsage: routerData.totalTokenUsage,
          ...(watchdogTokenUsage ? { watchdogTokenUsage } : {}),
          ...(recentWatchdogDiagnoses.length > 0 ? { recentWatchdogDiagnoses } : {}),
          pools: this.buildPools(allTickets),
          outbox: this.recentOutbox(allTickets),
        })
      } else {
        this.eventStream.advanceSeq()
      }
    }
    this.onTicketChanged?.({ type, data })
  }

  private dispatchLaneKey(poolKey: PoolKey): HostWorkerAdapter | PoolKey {
    const adapterKind = this.domain.getSettings().pools[poolKey].adapter
    return this.adapters[adapterKind] ?? this.adapters.memory ?? poolKey
  }

  private async executePoolDispatch(poolKey?: PoolKey): Promise<DispatchSummary> {
    const summary = await this.domain.dispatchLaunches(this.adapters, poolKey)
    if (!this.stopped) {
      if (summary.launched.length && this.domain.runnable().some(ticket => !poolKey || ticket.poolKey === poolKey)) {
        if (poolKey) void this.schedulePoolDispatch(poolKey)
      }
      if (this.domain.store.listTicketIndices().some(t => t.status === 'pause_requested' || t.status === 'cancel_requested')) {
        void this.scheduleControls()
      }
      this.drainOutbox()
      if (summary.launched.length || summary.errors.length) {
        this.notifyChange('dispatch.tick', summary)
      }
    }
    return summary
  }

  private runPoolDispatch(poolKey: PoolKey): Promise<DispatchSummary> {
    const laneKey = this.dispatchLaneKey(poolKey)
    const active = this.poolActiveDispatch.get(laneKey)
    const sharedLane = typeof laneKey !== 'string'
      && POOL_KEYS.filter(p => this.dispatchLaneKey(p) === laneKey).length > 1
    const scopedPool = sharedLane ? undefined : poolKey
    if (!active) {
      const next = this.executePoolDispatch(scopedPool).finally(() => {
        if (this.poolActiveDispatch.get(laneKey) === next) this.poolActiveDispatch.delete(laneKey)
      })
      this.poolActiveDispatch.set(laneKey, next)
      return next
    }
    const queued = this.poolQueuedDispatch.get(laneKey)
    if (queued) return queued
    const nextQueued = active
      .catch(() => {})
      .then(() => {
        if (this.poolQueuedDispatch.get(laneKey) === nextQueued) this.poolQueuedDispatch.delete(laneKey)
        return this.runPoolDispatch(poolKey)
      })
    this.poolQueuedDispatch.set(laneKey, nextQueued)
    return nextQueued
  }

  private schedulePoolDispatch(poolKey: PoolKey): Promise<DispatchSummary | { scheduled: true }> {
    const dispatched = this.runPoolDispatch(poolKey).catch(error => {
      if (!this.stopped) this.notifyChange('dispatch.tick', { errors: [String(error)] })
      return { scheduled: true as const }
    })
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  private async scheduleDeliveries() {
    const dispatched = this.domain.dispatchDeliveries(this.adapters).then(summary => {
      if (!this.stopped) {
        this.drainOutbox()
        if (summary.delivered.length || summary.stopped.length || summary.errors.length) {
          this.notifyChange('dispatch.tick', summary)
        }
        if (this.domain.store.listTicketIndices().some(t => t.status === 'pause_requested' || t.status === 'cancel_requested')) {
          void this.scheduleControls()
        }
        if (summary.stopped.some(id => this.domain.get(id)?.status === 'queued')) {
          void this.scheduleDispatch()
        }
      }
      return summary
    }).finally(() => this.deliveryDispatches.delete(dispatched))
    this.deliveryDispatches.add(dispatched)
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  private async scheduleControls() {
    const dispatched = this.domain.dispatchStops(this.adapters).then(summary => {
      if (!this.stopped) {
        this.syncLegacyAgyAppDrainAdapter()
        if (summary.stopped.length || summary.errors.length) this.notifyChange('dispatch.tick', summary)
        if (summary.stopped.some(id => this.domain.get(id)?.status === 'queued')) {
          void this.scheduleDispatch()
        }
      }
      return summary
    }).finally(() => this.controlDispatches.delete(dispatched))
    this.controlDispatches.add(dispatched)
    return Promise.race([dispatched, new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true })))])
  }

  private async scheduleDispatch() {
    this.domain.evaluateDue()
    const runs: Array<Promise<unknown>> = []
    const queuedPools = new Set(
      this.domain.store.listTicketIndices({ status: 'queued' }).map(row => resolveEffectiveExecutionPool(row.poolKey)),
    )
    for (const pool of EXECUTION_POOL_KEYS) {
      if (queuedPools.has(pool)) {
        runs.push(this.runPoolDispatch(pool).catch(error => {
          if (!this.stopped) this.notifyChange('dispatch.tick', { errors: [String(error)] })
          return { launched: [], delivered: [], stopped: [], errors: [] }
        }))
      }
    }
    if (this.domain.store.listEffects('delivery').length) {
      runs.push(this.scheduleDeliveries())
    }
    if (this.domain.store.listTicketIndices().some(t =>
      t.status === 'pause_requested' || t.status === 'cancel_requested' || (t.status === 'needs_reconcile' && t.stopTarget === 'cancelled'))) {
      runs.push(this.scheduleControls())
    }
    for (const runPromise of this.collectReadyParentVerifications()) {
      runs.push(runPromise)
    }
    if (!runs.length) return { scheduled: true as const }
    return Promise.race([
      Promise.allSettled(runs).then(() => ({ scheduled: true as const })),
      new Promise<{ scheduled: true }>(done => setImmediate(() => done({ scheduled: true }))),
    ])
  }

  private collectReadyParentVerifications(): Array<Promise<TicketView | undefined>> {
    const verifications: Array<Promise<TicketView | undefined>> = []
    for (const parentId of this.domain.listReadyWaitingParents()) {
      const parentRow = this.domain.store.getTicketIndex(parentId)
      const parentHandle = parentRow ? this.domain.store.getWorkerHandle(parentRow.activeAssignmentId) : undefined
      if (!parentRow || parentRow.status !== 'verifying' || !parentHandle || parentHandle.generation !== parentRow.activeGeneration) {
        continue
      }
      verifications.push(this.verifyResult(
        parentRow.id,
        parentHandle.assignmentId,
        parentHandle.generation,
        'verifying',
        () => this.domain.resumeVerification(parentRow.id, this.adapters),
      ))
    }
    return verifications
  }

  async runDispatchTick(): Promise<DispatchSummary> {
    this.domain.evaluateDue()
    const seenLanes = new Set<HostWorkerAdapter | PoolKey>()
    const launchRuns: Array<Promise<DispatchSummary>> = []
    for (const pool of EXECUTION_POOL_KEYS) {
      const laneKey = this.dispatchLaneKey(pool)
      if (seenLanes.has(laneKey)) continue
      seenLanes.add(laneKey)
      launchRuns.push(this.runPoolDispatch(pool))
    }
    const [poolResults, deliveries] = await Promise.all([
      Promise.all(launchRuns),
      this.domain.dispatchDeliveries(this.adapters),
    ])
    const controls = await this.domain.dispatchStops(this.adapters)
    await Promise.all(this.collectReadyParentVerifications())
    const summary: DispatchSummary = {
      launched: poolResults.flatMap(r => r.launched),
      delivered: deliveries.delivered,
      stopped: [...deliveries.stopped, ...controls.stopped],
      errors: [...poolResults.flatMap(r => r.errors), ...deliveries.errors, ...controls.errors],
    }
    if (!this.stopped) {
      this.syncLegacyAgyAppDrainAdapter()
      this.drainOutbox()
      if (summary.delivered.length || summary.stopped.length || summary.errors.length) {
        this.notifyChange('dispatch.tick', summary)
      }
    }
    return summary
  }

  private verificationPhaseKey(phase: 'running' | 'verifying', assignmentId: string, generation: number): string {
    return `${phase}:${this.assignmentKey(assignmentId, generation)}`
  }

  private verifyResult(id: string, assignmentId: string, generation: number,
    status: 'running' | 'verifying', work: () => Promise<TicketView | undefined>): Promise<TicketView | undefined> {
    const key = this.verificationPhaseKey(status, assignmentId, generation)
    const active = this.pendingVerifications.get(key)
    if (active) return active
    const pending = Promise.resolve().then(work).catch(error => {
      const current = this.domain.get(id)
      if (current?.assignmentId !== assignmentId || current.generation !== generation ||
          current.status !== status) return undefined
      return this.domain.needsReconcile(id, '执行轮验收异常 ' + String(error), assignmentId, generation)
    }).then(view => {
      if (!this.stopped && view) {
        this.syncLegacyAgyAppDrainAdapter()
        this.drainOutbox()
        this.notifyChange('worker.report', view)
        this.notifyTerminalDesktop(view)
        if (view.status !== 'verifying' || this.domain.listReadyWaitingParents().length > 0 || this.domain.hasPendingReconcileWork()) void this.scheduleDispatch()
      }
      return view
    }).finally(()=>this.pendingVerifications.delete(key))
    this.pendingVerifications.set(key,pending)
    return pending
  }

  private async checkPendingResults(): Promise<void> {
    const checks: Promise<unknown>[] = []
    for (const row of this.domain.store.listTicketIndices()) {
      if (row.status !== 'running' && row.status !== 'verifying') continue
      const handle = this.domain.store.getWorkerHandle(row.activeAssignmentId)
      if (!handle || this.stopped || handle.generation !== row.activeGeneration) continue
      const {assignmentId,generation} = handle
      if (this.pendingVerifications.has(this.verificationPhaseKey(row.status, assignmentId, generation))) continue
      const adapter = this.adapters[handle.adapter]
      if (row.status === 'running' && (!adapter?.capabilities?.canCollectMissedResult || !adapter.collectMissedResult)) continue
      checks.push(this.verifyResult(row.id, assignmentId, generation, row.status, async () => {
        const candidate = row.status === 'running' && adapter?.collectMissedResult
          ? await adapter.collectMissedResult(handle, {
              ticketId: row.id,
              accessMode: row.accessMode,
              gitDeliveryMode: row.gitDeliveryMode,
              workspaceDir: row.workspaceDir,
            })
          : null
        const report = candidate
          ? {
              assignmentId: candidate.assignmentId,
              generation: candidate.generation,
              requirementsVersion: candidate.requirementsVersion,
              threadId: candidate.threadId,
              turnId: candidate.turnId ?? null,
              summary: candidate.summary,
              accepted: candidate.accepted,
              evidence: candidate.evidence,
            }
          : null
        if (!report && row.status === 'running') return
        if (!adapter) throw new Error('执行端缺失')
        if (adapter.probeQuiescenceOnce) {
          const observed = await adapter.probeQuiescenceOnce(handle)
          if (observed.unknown) throw new Error(observed.reason ?? '执行状态未知')
          if (!observed.quiescent) return
        } else if (report) return
        const current = this.domain.store.getTicketIndex(row.id)
        if (current?.status !== row.status || current.activeAssignmentId !== assignmentId ||
            current.activeGeneration !== generation || current.requirementsVersion !== row.requirementsVersion) return
        if (report) return this.domain.verifyMissedResult(row.id, report, this.adapters)
        return this.domain.resumeVerification(row.id,this.adapters)
      }))
    }
    if (checks.length) await Promise.race([
      Promise.allSettled(checks), new Promise<void>(resolve=>setTimeout(resolve,50).unref()),
    ])
  }

  async runWatchdogTick(): Promise<WatchdogReport> {
    if (this.watchdogInFlight) return this.watchdogInFlight
    const run = (async () => {
      if (this.domain.hasPendingReconcileWork()) void this.scheduleDispatch()
      await this.checkPendingResults()
      const report = await this.watchdog.inspectOnce()
      if (!this.stopped) {
        this.syncLegacyAgyAppDrainAdapter()
        this.drainOutbox()
        if (report.autoRecovered?.length) {
          void this.scheduleDispatch()
        }
        const applied = report.reconciled.some(entry => entry.applied)
        const hasAutoRecovered = Boolean(report.autoRecovered?.length)
        this.notifyChange('watchdog.tick', {
          checkedAt: report.checkedAt,
          inspectedCount: report.inspectedCount,
          reconciledCount: report.reconciled.length,
          ...(hasAutoRecovered ? { autoRecovered: report.autoRecovered } : {}),
          ...((applied || hasAutoRecovered) && this.eventStream.clientCount > 0 ? { tickets: this.domain.listSummaries({ all: true }) } : {}),
        })
        if (applied) {
          for (const entry of report.reconciled) {
            if (!entry.applied) continue
            const view = this.domain.get(entry.ticketId)
            if (view) this.notifyTerminalDesktop(view)
          }
          this.notifyChange('watchdog.reconciled', report)
        }
      }
      return report
    })()
    this.watchdogInFlight = run
    try {
      return await run
    } finally {
      if (this.watchdogInFlight === run) {
        this.watchdogInFlight = null
      }
    }
  }

  private checkHostAndOrigin(req: IncomingMessage, res: ServerResponse): boolean {
    const expectedHost = `127.0.0.1:${this.boundPort}`
    if (req.headers.host !== expectedHost) {
      sendJson(res, 403, { error: `拒绝非环回固定 Host 请求: ${String(req.headers.host ?? '')}` })
      return false
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin.trim().length > 0) {
      const trimmedOrigin = origin.trim()
      if (!this.allowOrigins.has(trimmedOrigin)) {
        sendJson(res, 403, { error: `拒绝跨源 Origin 请求: ${trimmedOrigin}` })
        return false
      }
    }
    return true
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkHostAndOrigin(req, res)) return
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (urlPath === '/mcp/worker') {
      await this.handleWorkerEndpoint(req, res)
      return
    }
    if (urlPath === '/mcp') {
      await this.handleRouterEndpoint(req, res)
      return
    }
    if (urlPath === '/admin/reconcile-cancel') {
      await this.handleAdminReconcileCancel(req, res)
      return
    }
    if (urlPath === '/backup') {
      await this.handleBackupEndpoint(req, res)
      return
    }
    if (urlPath === '/router/foreground') return this.handleForeground(req, res)
    if (urlPath === '/router/turn') {
      await this.handleRouterTurn(req, res)
      return
    }
    if (urlPath === '/router/heartbeat') {
      await this.handleRouterHeartbeat(req, res)
      return
    }
    if (urlPath === '/router/push-claim') {
      await this.handleRouterPushClaim(req, res)
      return
    }
    if (urlPath === '/policy') {
      await this.handlePolicyEndpoint(req, res)
      return
    }
    if (urlPath === '/events') {
      await this.handleEventsEndpoint(req, res)
      return
    }
    if (urlPath === '/threads/lifecycle') {
      await this.handleThreadLifecycleEndpoint(req, res)
      return
    }
    if (urlPath === '/sources/poll') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Sources poll 端点仅接受 POST' })
        return
      }
      if (!this.verifyRouterAuth(req, res)) return
      if (this.stopped) {
        sendJson(res, 503, { error: 'Coordinator 正在停机' })
        return
      }
      try {
        const report = await this.runSourcePollOnce()
        sendJson(res, 200, report)
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (urlPath === '/watchdog/once') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Watchdog 端点仅接受 POST' })
        return
      }
      if (!this.verifyRouterAuth(req, res)) return
      if (this.stopped) {
        sendJson(res, 503, { error: 'Coordinator 正在停机' })
        return
      }
      try {
        const report = await this.runWatchdogTick()
        sendJson(res, 200, { mode: 'daemon', port: this.boundPort, ...report })
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (urlPath === '/watchdog/explain' && req.method === 'GET') {
      if (!this.verifyRouterAuth(req, res)) return
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const ticketId = reqUrl.searchParams.get('ticket')?.trim() ?? ''
      if (!ticketId) {
        sendJson(res, 400, { error: '缺少 ticket 参数' })
        return
      }
      const workspace = reqUrl.searchParams.get('workspace')?.trim()
      if (workspace) {
        const rawSurface = reqUrl.searchParams.get('surface')?.trim()
        const rawSession = reqUrl.searchParams.get('clientSessionId')?.trim()
        const channel = rawSurface && rawSession
          ? { surface: parsePoolKey(rawSurface, 'surface'), clientSessionId: rawSession }
          : undefined
        if (!this.domain.canReadReference(ticketId.toUpperCase(), workspace, channel)) {
          sendJson(res, 403, { error: '目标不属于当前工作区' })
          return
        }
      }
      const explanation = await new IndependentWatchdog(this.paths).explainTicket(ticketId)
      sendJson(res, 200, explanation)
      return
    }
    if (urlPath === '/router/delivery-audit' && req.method === 'GET') {
      if (!this.verifyRouterAuth(req, res)) return
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const outboxId = reqUrl.searchParams.get('outboxId')?.trim() ?? ''
      if (!outboxId) {
        sendJson(res, 400, { error: '缺少 outboxId 参数' })
        return
      }
      const workspace = reqUrl.searchParams.get('workspace')?.trim()
      if (workspace) {
        const rawSurface = reqUrl.searchParams.get('surface')?.trim()
        const rawSession = reqUrl.searchParams.get('clientSessionId')?.trim()
        const channel = rawSurface && rawSession
          ? { surface: parsePoolKey(rawSurface, 'surface'), clientSessionId: rawSession }
          : undefined
        if (!this.domain.canReadReference(`delivery:${outboxId}`, workspace, channel)) {
          sendJson(res, 403, { error: '目标不属于当前工作区' })
          return
        }
      }
      const audit = getDeliveryAudit(this.domain.store, outboxId)
      if (!audit) {
        sendJson(res, 404, { error: '未找到投递审计记录' })
        return
      }
      sendJson(res, 200, audit)
      return
    }
    if (urlPath === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, port: this.boundPort, pid: process.pid, buildInfo: this.buildInfo })
      return
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  private verifyRouterAuth(req: IncomingMessage, res: ServerResponse): boolean {
    const token = readBearerToken(req)
    if (!token || !timingSafeHexEqual(sha256Hex(token), sha256Hex(this.authToken))) {
      sendJson(res, 401, { error: 'Router Bearer Token 无效或缺失' })
      return false
    }
    return true
  }

  private verifyAdminAuth(req: IncomingMessage, res: ServerResponse): boolean {
    const token = readBearerToken(req)
    if (
      !token
      || !timingSafeHexEqual(sha256Hex(token), sha256Hex(this.adminToken))
      || timingSafeHexEqual(sha256Hex(token), sha256Hex(this.authToken))
    ) {
      sendJson(res, 401, { error: 'Admin Bearer Token 无效或缺失' })
      return false
    }
    return true
  }

  private async handleAdminReconcileCancel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { error: '管理员核销端点禁止携带 Origin 头的浏览器或面板跨源请求' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: '管理员核销端点仅接受 POST' })
      return
    }
    if (!this.verifyAdminAuth(req, res)) return
    if (this.stopped) {
      sendJson(res, 503, { error: 'Coordinator 正在停机' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = asObj(await readJsonBody(req))
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    try {
      if (body.confirmNoActiveExecution !== true) {
        throw new Error('人工核销通道必须显式传入 confirmNoActiveExecution: true')
      }
      const rawId = typeof body.id === 'string' ? body.id.trim() : ''
      const ticketId = /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
      if (!ticketId) throw new Error('缺少有效的工单编号')
      const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId.trim() : randomUUID()
      if (body.assignmentId !== undefined && typeof body.assignmentId !== 'string') {
        throw new Error('assignmentId 必须为字符串')
      }
      const expectedAssignmentId = typeof body.assignmentId === 'string' ? body.assignmentId.trim() : undefined
      if (body.assignmentId !== undefined && !expectedAssignmentId) {
        throw new Error('assignmentId 不能为空字符串')
      }
      let expectedGeneration: number | undefined
      if (body.generation !== undefined) {
        if (typeof body.generation !== 'number' || !Number.isSafeInteger(body.generation) || body.generation < 1) {
          throw new Error('generation 必须为正整数')
        }
        expectedGeneration = body.generation
      }
      if (body.ackDirtyLease !== undefined && typeof body.ackDirtyLease !== 'boolean') {
        throw new Error('ackDirtyLease 必须为布尔值')
      }
      const ackDirtyLease = body.ackDirtyLease === true
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        throw new Error('reason 必须为字符串')
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined
      if (body.reason !== undefined && !reason) {
        throw new Error('reason 不能为空字符串')
      }
      let expectedChannel: ChannelContext | undefined
      const hasSurface = body.surface !== undefined
      const hasClient = body.clientSessionId !== undefined
      if (hasSurface !== hasClient) {
        throw new Error('surface 与 clientSessionId 必须同时提供或同时省略')
      }
      if (hasSurface && hasClient) {
        const surface = parsePoolKey(body.surface, 'surface')
        const clientSessionId = typeof body.clientSessionId === 'string' ? body.clientSessionId.trim() : ''
        if (!clientSessionId) throw new Error('clientSessionId 不能为空')
        if (this.domain.store.isKnownWorkerHostSessionId(clientSessionId)) {
          throw new Error('禁止使用后台 Worker 会话身份')
        }
        expectedChannel = { surface, clientSessionId }
      }
      const expectedRevision = parseOptionalNonNegativeInt(body.foregroundRevision)
      if (body.workspace !== undefined && (typeof body.workspace !== 'string' || !body.workspace.trim())) {
        throw new Error('工作目录 不能为空')
      }
      const expectedWorkspace = typeof body.workspace === 'string' ? body.workspace.trim() : undefined

      const existing = this.domain.get(ticketId)
      const expectedScope = existing ? `reconcile:${existing.id}:cancel` : null
      const priorOp = expectedScope ? this.domain.store.getDoc<{ scope: string }>('op', opId) : undefined
      const isReplay = Boolean(priorOp && expectedScope && priorOp.scope === expectedScope)
      if (!existing) throw new Error('工单不存在')
      if (existing.status !== 'needs_reconcile' && !isReplay) {
        throw new ReconcileError('precondition_failed', null, `工单 ${existing.id} 当前状态为 ${existing.status}，仅 needs_reconcile 状态允许使用 confirmNoActiveExecution`)
      }

      let backup: BackupMetadata | null = null
      const controlled = await this.domain.reconcile({
        opId,
        id: ticketId,
        action: 'cancel',
        adapters: this.adapters,
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        ...(expectedAssignmentId !== undefined ? { expectedAssignmentId } : {}),
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        ackDirtyLease,
        ...(expectedChannel ? { expectedChannel, actor: expectedChannel } : {}),
        ...(expectedWorkspace !== undefined ? { expectedWorkspace } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(reason !== undefined ? { reason } : {}),
        beforeCommit: () => {
          try {
            backup = this.createStateBackup('admin-reconcile-cancel')
          } catch (error) {
            throw new AdminBackupAbortError(
              `核销前自动备份失败，已中止核销: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        },
      })
      const dispatch = await this.scheduleControls()
      this.syncLegacyAgyAppDrainAdapter()
      const ticket = this.domain.get(controlled.id) ?? controlled
      this.notifyChange('ticket.controlled', { ticket, dispatch })
      const audit = this.domain.getReconcileAudit(ticket.id).at(-1) ?? null
      sendJson(res, 200, { ticket: compactTicketForRouter(ticket), dispatch, audit, ...(backup ? { backup } : {}) })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const statusCode = error instanceof AdminBackupAbortError
        ? 500
        : (error instanceof ReconcileError ? 409 : 400)
      sendJson(res, statusCode, { error: msg })
    }
  }

  private async handleBackupEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { error: '备份端点禁止携带 Origin 头的浏览器或面板跨源请求' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: '备份端点仅接受 POST' })
      return
    }
    if (!this.verifyRouterAuth(req, res)) return
    if (this.stopped) {
      sendJson(res, 503, { error: 'Coordinator 正在停机' })
      return
    }
    let body: Record<string, unknown>
    try {
      body = asObj(await readJsonBody(req))
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (body.list !== undefined && typeof body.list !== 'boolean') {
      sendJson(res, 400, { error: 'list 必须为布尔值' })
      return
    }
    if (body.reason !== undefined && (typeof body.reason !== 'string' || !body.reason.trim())) {
      sendJson(res, 400, { error: 'reason 必须为非空字符串' })
      return
    }
    if (body.list === true && body.reason !== undefined) {
      sendJson(res, 400, { error: 'list 与 reason 不能同时指定' })
      return
    }
    try {
      if (body.list === true) {
        sendJson(res, 200, { ok: true, backups: listBackups(this.paths.backupsDir) })
        return
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : 'manual'
      const backup = this.createStateBackup(reason)
      sendJson(res, 200, backup)
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async handleRouterEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const residentTokenHeader = typeof req.headers[RESIDENT_ROUTER_TOKEN_HEADER] === 'string'
      ? req.headers[RESIDENT_ROUTER_TOKEN_HEADER].trim()
      : ''
    const isResidentTokenPresent = residentTokenHeader.length > 0
    const isResidentTokenValid = isResidentTokenPresent && this.residentRouter.verifyToken(residentTokenHeader)
    if (isResidentTokenPresent && !isResidentTokenValid) {
      sendJson(res, 401, { error: 'Resident Router Token 无效' })
      return
    }
    if (!isResidentTokenValid && !this.verifyRouterAuth(req, res)) return
    const sessionHeader = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id'].trim()
      : undefined

    if (req.method === 'GET') {
      if (!sessionHeader) {
        sendJson(res, 400, { error: 'SSE 订阅缺少 Mcp-Session-Id 头' })
        return
      }
      const session = this.sessions.get(sessionHeader)
      if (!session) {
        sendJson(res, 404, { error: 'Mcp-Session-Id 不存在或守护进程已重启' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Mcp-Session-Id': session.id,
      })
      const removeClient = () => { session.sseClients.delete(res) }
      req.on('close', removeClient)
      res.on('close', removeClient)
      res.on('error', removeClient)
      try {
        res.write(': connected\n\n')
      } catch {
        removeClient()
        return
      }
      session.sseClients.add(res)
      this.outboxRelay.flushPendingForSession(session)
      return
    }

    if (req.method === 'DELETE') {
      if (!sessionHeader || !this.sessions.has(sessionHeader)) {
        sendJson(res, 404, { error: 'Mcp-Session-Id 不存在' })
        return
      }
      const session = this.sessions.get(sessionHeader)!
      for (const sse of session.sseClients) sse.end()
      this.sessions.delete(sessionHeader)
      res.writeHead(204).end()
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, rpcErr(null, -32700, error instanceof Error ? error.message : String(error)))
      return
    }

    const reqObj = asObj(body)
    const method = typeof reqObj.method === 'string' ? reqObj.method : ''
    const rpcReq: JsonRpcRequest = {
      id: typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined,
      method,
      params: asObj(reqObj.params),
    }

    if (method === 'initialize') {
      const lsAddr = typeof req.headers['x-antigravity-ls-address'] === 'string'
        ? req.headers['x-antigravity-ls-address'].trim()
        : ''
      const lsCsrf = typeof req.headers['x-antigravity-csrf-token'] === 'string'
        ? req.headers['x-antigravity-csrf-token'].trim()
        : ''
      const lsProjectId = typeof req.headers['x-antigravity-project-id'] === 'string'
        ? req.headers['x-antigravity-project-id'].trim()
        : undefined
      if (lsAddr && lsCsrf && isLoopbackLsAddress(lsAddr)) {
        try {
          saveAgyAppEndpointInfo(this.paths.agyAppEndpointPath, {
            address: lsAddr,
            csrfToken: lsCsrf,
            ...(lsProjectId ? { projectId: lsProjectId } : {}),
          })
        } catch {}
      }

      const sessionId = randomUUID()
      const headerSurface = req.headers['x-super-agent-surface']
      const headerClientId = req.headers['x-super-agent-client-session']
      const headerMultiplexed = req.headers['x-super-agent-multiplexed'] === '1'
      const encoded = req.headers['x-super-agent-workspace-encoded']
      let headerWorkspace = String(req.headers['x-super-agent-workspace'] ?? '').trim()
      if (typeof encoded === 'string') {
        try { headerWorkspace = decodeURIComponent(encoded) } catch {
          sendJson(res, 400, rpcErr(rpcReq.id, -32602, '无效的工作区路径编码'))
          return
        }
      }
      if (/^\/+$/.test(headerWorkspace)) {
        headerWorkspace = ''
      }
      let boundChannel: ChannelContext | undefined
      let pendingClientSessionId: string | undefined
      let multiplexed = headerMultiplexed
      let explicitClientSession = false
      let boundSurface: PoolKey | undefined
      if (headerSurface !== undefined) {
        let surface: PoolKey
        try {
          surface = parsePoolKey(headerSurface, 'x-super-agent-surface')
        } catch (error) {
          sendJson(res, 400, rpcErr(rpcReq.id, -32602, error instanceof Error ? error.message : String(error)))
          return
        }
        boundSurface = surface
        if (typeof headerClientId === 'string' && headerClientId.trim() && !headerMultiplexed) {
          boundChannel = { surface, clientSessionId: headerClientId.trim() }
          explicitClientSession = true
          multiplexed = false
        } else {
          boundChannel = { surface, clientSessionId: sessionId }
        }
      } else if (typeof headerClientId === 'string' && headerClientId.trim() && !headerMultiplexed) {
        pendingClientSessionId = headerClientId.trim()
        multiplexed = false
      }
      if (req.headers['x-super-agent-inbox'] === 'idle' &&
          (!boundChannel || !headerWorkspace || multiplexed || this.domain.store.isKnownWorkerHostSessionId(boundChannel.clientSessionId))) {
        sendJson(res, 400, rpcErr(rpcReq.id, -32602, '回投需要独立前台与真实目录'))
        return
      }
      this.sessions.set(sessionId, {
        id: sessionId,
        multiplexed,
        explicitClientSession,
        ...(boundSurface !== undefined ? { boundSurface } : {}),
        requireOutboxAck: req.headers['x-super-agent-outbox-ack'] === '1',
        workspaceBound: Boolean(headerWorkspace),
        whenIdle: req.headers['x-super-agent-inbox'] === 'idle',
        ...(isResidentTokenValid ? { residentRouter: true } : {}),
        channel: boundChannel,
        ...(headerWorkspace ? { defaultWorkspace: this.domain.normalizeWorkspaceScope(headerWorkspace) } : {}),
        pendingClientSessionId,
        sseClients: new Set(),
      })
      sendJson(res, 200, rpcOk(rpcReq.id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
        serverInfo: { name: 'super-agent', version: '0.1.0' },
      }), { 'Mcp-Session-Id': sessionId })
      return
    }

    if (!sessionHeader) {
      sendJson(res, 400, rpcErr(rpcReq.id, -32600, '缺少 Mcp-Session-Id 头'))
      return
    }
    const session = this.sessions.get(sessionHeader)
    if (!session) {
      sendJson(res, 404, rpcErr(rpcReq.id, -32001, 'Unknown or expired Mcp-Session-Id'))
      return
    }

    if (method === 'notifications/initialized') {
      res.writeHead(202).end()
      return
    }
    if (method === 'ping') {
      sendJson(res, 200, rpcOk(rpcReq.id, {}))
      return
    }
    if (method === 'tools/list') {
      sendJson(res, 200, rpcOk(rpcReq.id, { tools: ROUTER_TOOLS }))
      return
    }
    if (method === 'resources/list') {
      sendJson(res, 200, rpcOk(rpcReq.id, {
        resources: [{
          uri: 'ui://super-agent/panel.html',
          name: 'Super Agent 控制台面板',
          mimeType: 'text/html;profile=mcp-app',
          _meta: { ui: { prefersBorder: false } },
        }],
      }))
      return
    }
    if (method === 'resources/read') {
      const uri = typeof rpcReq.params?.uri === 'string' ? rpcReq.params.uri : ''
      if (uri !== 'ui://super-agent/panel.html') {
        sendJson(res, 200, rpcErr(rpcReq.id, -32002, `未知面板资源: ${uri}`))
        return
      }
      sendJson(res, 200, rpcOk(rpcReq.id, {
        contents: [{
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: this.panelHtmlProvider(),
          _meta: { ui: { prefersBorder: false } },
        }],
      }))
      return
    }
    if (method === 'tools/call') {
      if (isResidentTokenPresent && !this.residentRouter.verifyActiveTurnToken(residentTokenHeader)) {
        sendJson(res, 401, { error: 'Resident Router 回合凭证已失效或不在活跃回合中' })
        return
      }
      try {
        const result = isResidentTokenValid || session.residentRouter
          ? await this.executeResidentRouterTool(rpcReq.params ?? {}, req)
          : await this.executeRouterTool(session, rpcReq.params ?? {}, req)
        sendJson(res, 200, rpcOk(rpcReq.id, result))
      } catch (error) {
        sendJson(res, 200, rpcErr(rpcReq.id, -32000, error instanceof Error ? error.message : String(error)))
      }
      return
    }
    sendJson(res, 200, rpcErr(rpcReq.id, -32601, `未知 MCP 方法: ${method}`))
  }

  private parseChannelArgs(args: Record<string, unknown>): {
    requestedSurface?: PoolKey
    requestedClient?: string
  } {
    const requestedSurface = args.surface !== undefined ? parsePoolKey(args.surface, 'surface') : undefined
    let requestedClient: string | undefined
    if (args.clientSessionId !== undefined) {
      if (typeof args.clientSessionId !== 'string' || !args.clientSessionId.trim()) {
        throw new Error('clientSessionId 必须为非空字符串')
      }
      requestedClient = args.clientSessionId.trim()
    }
    return { requestedSurface, requestedClient }
  }

  private assertChannelConsistent(
    bound: ChannelContext,
    requestedSurface?: PoolKey,
    requestedClient?: string,
  ): void {
    if (requestedSurface !== undefined && requestedSurface !== bound.surface) {
      throw new Error(`会话已绑定 ${bound.surface}，禁止伪造切换至 ${requestedSurface}`)
    }
    if (requestedClient !== undefined && requestedClient !== bound.clientSessionId) {
      throw new Error('会话已绑定 clientSessionId，禁止在同一 MCP 会话内冒用其他窗口标识')
    }
  }

  private resolveSessionChannel(
    session: RouterSession,
    args: Record<string, unknown>,
  ): ChannelContext | undefined {
    const { requestedSurface, requestedClient } = this.parseChannelArgs(args)
    if (session.multiplexed) {
      const surface = requestedSurface ?? session.channel?.surface
      if (surface === undefined) {
        if (requestedClient !== undefined) {
          session.pendingClientSessionId = requestedClient
        }
        return undefined
      }
      return {
        surface,
        clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.channel?.clientSessionId ?? session.id,
      }
    }
    if (session.channel) {
      this.assertChannelConsistent(session.channel, requestedSurface, requestedClient)
      return session.channel
    }
    if (requestedSurface === undefined) {
      if (requestedClient !== undefined) {
        session.pendingClientSessionId = requestedClient
      }
      return undefined
    }
    session.channel = {
      surface: requestedSurface,
      clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.id,
    }
    this.outboxRelay.flushPendingForSession(session)
    return session.channel
  }

  private peekSubmitChannel(session: RouterSession, args: Record<string, unknown>): ChannelContext {
    const { requestedSurface, requestedClient } = this.parseChannelArgs(args)
    if (session.multiplexed) {
      const surface = requestedSurface ?? session.channel?.surface
      if (surface === undefined) {
        throw new Error(
          '当前 MCP 会话未绑定接入端（surface）；请在 sa_submit 参数中显式传入 surface（agy-app | agy-cli | codex-cli），或在请求头设置 x-super-agent-surface',
        )
      }
      return {
        surface,
        clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.channel?.clientSessionId ?? session.id,
      }
    }
    if (session.channel) {
      this.assertChannelConsistent(session.channel, requestedSurface, requestedClient)
      return session.channel
    }
    if (requestedSurface === undefined) {
      throw new Error(
        '当前 MCP 会话未绑定接入端（surface）；请在 sa_submit 参数中显式传入 surface（agy-app | agy-cli | codex-cli），或在请求头设置 x-super-agent-surface',
      )
    }
    return {
      surface: requestedSurface,
      clientSessionId: requestedClient ?? session.pendingClientSessionId ?? session.id,
    }
  }

  private sampleRouterSessionUsage(options: {
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly transcriptPath?: string | null
  }): TokenUsageSummary | null {
    if (options.surface === 'codex-cli') {
      return readCodexRolloutUsage({
        ...(options.transcriptPath ? { transcriptPath: options.transcriptPath } : {}),
        threadId: options.clientSessionId,
      })
    }
    const brainDir = options.surface === 'agy-cli'
      ? join(homedir(), '.gemini', 'antigravity-cli', 'brain')
      : join(homedir(), '.gemini', 'antigravity', 'brain')
    return readAgyTranscriptUsage({
      ...(options.transcriptPath ? { transcriptPath: options.transcriptPath } : {}),
      brainDir,
      conversationId: options.clientSessionId,
      source: options.surface,
    })
  }

  private reconcileStaleActiveRouterSessions(options?: {
    readonly startup?: boolean
    readonly nowMs?: number
  }): void {
    const startup = options?.startup === true
    const parsedClock = Date.parse(this.clockFn())
    const nowMs = options?.nowMs ?? (Number.isFinite(parsedClock) ? parsedClock : Date.now())
    for (const row of this.domain.store.listRouterSessions()) {
      if (row.status !== 'active') continue
      if (!startup && this.residentRouter.hasActiveWindowTurn(row.surface, row.clientSessionId)) continue
      const updatedMs = Date.parse(row.updatedAt)
      if (startup || !Number.isFinite(updatedMs) || (nowMs - updatedMs) > ACTIVE_ROUTER_SESSION_TTL_MS) {
        this.domain.store.upsertRouterSession({
          ...row,
          status: 'idle',
          updatedAt: row.updatedAt,
        })
      }
    }
  }

  private refreshTranscriptUsagesThrottled(): void {
    const parsedClock = Date.parse(this.clockFn())
    const nowMs = Number.isFinite(parsedClock) ? parsedClock : Date.now()
    this.reconcileStaleActiveRouterSessions({ nowMs })
    const policy = this.domain.getAutoRoutePolicy()
    for (const row of this.domain.store.listRouterSessions()) {
      if (isPollutedInternalRouterSessionRow(row)) continue
      if (resolveSurfaceAutoRoute(policy, row.surface).effective === 'passthrough') continue
      if (this.directTurnSessions.has(`${row.surface}\0${row.clientSessionId}`)) continue
      if (row.status !== 'active' && !row.transcriptPath) continue
      if (row.status !== 'active') {
        const updatedMs = Date.parse(row.updatedAt)
        if (row.tokenUsage !== null && Number.isFinite(updatedMs) && (nowMs - updatedMs) > 60_000) {
          continue
        }
      }
      const throttleMs = row.status === 'active' ? 2000 : 30_000
      const key = `router:${row.surface}:${row.clientSessionId}`
      const prevAt = this.transcriptPollAt.get(key) ?? 0
      if (nowMs - prevAt < throttleMs) continue
      this.transcriptPollAt.set(key, nowMs)
      const cumulative = this.sampleRouterSessionUsage({
        surface: row.surface,
        clientSessionId: row.clientSessionId,
        transcriptPath: row.transcriptPath,
      })
      const selfUsage = subtractTokenUsage(cumulative, row.baselineUsage)
      if (selfUsage && !isSameTokenUsage(row.tokenUsage, selfUsage)) {
        this.domain.store.upsertRouterSession({
          ...row,
          tokenUsage: selfUsage,
          updatedAt: new Date().toISOString(),
        })
      }
    }
    for (const ticket of this.domain.store.listTicketIndices()) {
      const isActive = ticket.status === 'running' || ticket.status === 'waiting'
      const updatedMs = Date.parse(ticket.updatedAt)
      const isRecentMissing = !isActive && Number.isFinite(updatedMs) && (nowMs - updatedMs) <= 300_000
      if (!isActive && !isRecentMissing) continue
      if (!ticket.activeAssignmentId) continue
      const handle = this.domain.store.getWorkerHandle(ticket.activeAssignmentId)
      if (!handle || (handle.adapter !== 'agy-app' && handle.adapter !== 'agy-cli')) continue
      if (!isActive && handle.tokenUsage !== null) continue
      const key = `worker:${handle.assignmentId}:${handle.generation}`
      const prevAt = this.transcriptPollAt.get(key) ?? 0
      if (nowMs - prevAt < (isActive ? 2000 : 30_000)) continue
      this.transcriptPollAt.set(key, nowMs)
      const usage = handle.adapter === 'agy-cli'
        ? (readAgySessionTreeUsage({
            brainDir: join(this.paths.homeDir, 'agy-gemini', 'antigravity-cli', 'brain'),
            conversationId: handle.hostSessionId,
            source: 'agy-cli',
          }) ?? readAgySessionTreeUsage({
            brainDir: join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
            conversationId: handle.hostSessionId,
            source: 'agy-cli',
          }))
        : readAgyTranscriptUsage({
            brainDir: join(homedir(), '.gemini', 'antigravity', 'brain'),
            conversationId: handle.hostSessionId,
            source: handle.adapter,
          })
      if (usage && !isSameTokenUsage(handle.tokenUsage, usage)) {
        this.domain.recordTokenUsage(handle.assignmentId, handle.generation, usage)
      }
    }
    if (this.transcriptPollAt.size > 500) {
      for (const [k, polledAt] of this.transcriptPollAt) {
        if (nowMs - polledAt > 120_000) {
          this.transcriptPollAt.delete(k)
        }
      }
    }
  }

  private buildRouterSessionsSnapshot(
    allTickets: readonly TicketSummaryView[],
    filter?: { readonly surface?: PoolKey; readonly workspace?: string; readonly all?: boolean },
  ): {
    readonly allRouterSessions: RouterSessionView[]
    readonly filteredRouterSessions: RouterSessionView[]
    readonly routerSelfTokenUsage: TokenUsageSummary | null
    readonly workerPoolTokenUsage: TokenUsageSummary | null
    readonly watchdogTokenUsage: TokenUsageSummary | null
    readonly totalTokenUsage: TokenUsageSummary | null
  } {
    this.reconcileStaleActiveRouterSessions()
    const workerHostSessions = new Set(this.domain.store.listAllWorkerHostSessionIds(5000))
    const ticketsBySessionKey = new Map<string, TicketSummaryView[]>()
    for (const t of allTickets) {
      const k = `${t.surface}\0${t.clientSessionId}`
      const list = ticketsBySessionKey.get(k)
      if (list) list.push(t)
      else ticketsBySessionKey.set(k, [t])
    }
    const allRouterSessions: RouterSessionView[] = []
    const ledgerSelfUsages: Array<TokenUsageSummary | null> = []
    for (const row of this.domain.store.listRouterSessions()) {
      if (
        !row.clientSessionId
        || row.clientSessionId.startsWith('cli-')
        || row.clientSessionId.startsWith('bridge-')
        || workerHostSessions.has(row.clientSessionId)
        || this.residentRouter.isActiveResidentSession(row.clientSessionId)
        || isPollutedInternalRouterSessionRow(row)
      ) {
        continue
      }
      ledgerSelfUsages.push(row.tokenUsage)
      const ownedTickets = ticketsBySessionKey.get(`${row.surface}\0${row.clientSessionId}`) ?? []
      const activeTicketCount = ownedTickets.filter(
        t => !['completed', 'cancelled', 'failed', 'paused'].includes(t.status),
      ).length
      const inUse = row.status === 'active' || activeTicketCount > 0
      if (!inUse) continue
      const spawnedWorkerTokenUsage = aggregateTokenUsage(ownedTickets.map(t => t.tokenUsage))
      const attributedTokenUsage = aggregateTokenUsage([row.tokenUsage, spawnedWorkerTokenUsage])
      const isPartial = row.tokenUsage === null && spawnedWorkerTokenUsage !== null
      allRouterSessions.push({
        surface: row.surface,
        clientSessionId: row.clientSessionId,
        workspace: row.workspaceDir,
        status: row.status,
        title: row.title,
        selfTokenUsage: row.tokenUsage,
        spawnedWorkerTokenUsage,
        attributedTokenUsage,
        isPartial,
        ticketIds: ownedTickets.map(t => t.id),
        activeTicketCount,
        updatedAt: row.updatedAt,
      })
    }
    const filteredRouterSessions = filter?.all
      ? allRouterSessions
      : allRouterSessions.filter(item => {
          if (filter?.surface !== undefined && item.surface !== filter.surface) return false
          if (filter?.workspace !== undefined && item.workspace !== filter.workspace) return false
          return true
        })
    const residentUsage = this.residentRouter.getTokenUsage()
    const routerSelfTokenUsage = this.residentRouter.hasHandledTurn()
      ? residentUsage
      : aggregateTokenUsage(ledgerSelfUsages)
    const workerPoolTokenUsage = aggregateTokenUsage(allTickets.map(t => t.tokenUsage))
    const watchdogTokenUsage = aggregateWatchdogTokenUsage(this.domain.store)
    const totalTokenUsage = aggregateTokenUsage([routerSelfTokenUsage, workerPoolTokenUsage, watchdogTokenUsage])
    return {
      allRouterSessions,
      filteredRouterSessions,
      routerSelfTokenUsage,
      workerPoolTokenUsage,
      watchdogTokenUsage,
      totalTokenUsage,
    }
  }

  async runSourcePollOnce(): Promise<SourcePollerReport> {
    if (this.sourcePollerInFlight) return this.sourcePollerInFlight
    this.sourcePollerInFlight = (async () => {
      const report = await this.sourcePoller.pollOnce()
      if (report.totalIngested > 0) {
        const dispatch = await this.runDispatchTick()
        this.notifyChange('sources.polled', { report, dispatch })
      }
      return report
    })().finally(() => {
      this.sourcePollerInFlight = null
    })
    return this.sourcePollerInFlight
  }

  private buildPanelStructuredContent(args: Record<string, unknown>, sessionChannel?: ChannelContext) {
    const all = args.all === true
    const includeArchived = args.includeArchived === true
    const surface: PoolKey | undefined = isPoolKey(args.surface) ? args.surface : sessionChannel?.surface
    let workspace: string | undefined
    if (args.workspace !== undefined && args.workspace !== null) {
      if (typeof args.workspace !== 'string' || !args.workspace.trim()) {
        throw new Error('工作目录 不能为空')
      }
      workspace = args.workspace.trim()
    }
    const allTickets = this.domain.listSummaries({ all: true, includeArchived })
    const normalizedWorkspace = workspace !== undefined ? this.domain.normalizeWorkspaceScope(workspace) : undefined
    const tickets = all
      ? allTickets
      : allTickets.filter(ticket => {
          if (normalizedWorkspace !== undefined && ticket.workspace !== normalizedWorkspace) return false
          if (surface !== undefined && ticket.surface !== surface) return false
          return true
        })
    const archivedCount = this.domain.countArchived(all ? { all: true } : {
      ...(workspace !== undefined ? { workspace } : {}),
      ...(surface !== undefined ? { surface } : {}),
    })
    const ticketById = new Map(tickets.map(ticket => [ticket.id, ticket]))
    const revisions = this.domain.store.foregroundRevisions()
    const seenAttentionIds = new Set<string>()
    const seenAmbigEvents = new Set<string>()
    const attentions: Array<Record<string, unknown>> = []
    for (const pending of this.domain.store.listPendingAttentions()) {
      const projected = this.projectAttentionForView(pending, {
        ticketById,
        revisions,
        normalizedWorkspace,
        sessionChannel,
        all,
      })
      if (!projected) continue
      if (pending.assignmentId.startsWith('ambiguous-event:')) {
        if (seenAmbigEvents.has(pending.assignmentId)) continue
        seenAmbigEvents.add(pending.assignmentId)
      } else {
        if (seenAttentionIds.has(pending.id)) continue
        seenAttentionIds.add(pending.id)
      }
      attentions.push(projected)
    }
    const pools = this.buildPools(allTickets)
    const routerData = this.buildRouterSessionsSnapshot(allTickets, { all, surface, workspace: normalizedWorkspace })
    const recentWatchdogDiagnoses = listRecentWatchdogDiagnoses(this.domain.store, 10)
      .filter(item => all || ticketById.has(item.ticketId))
    return {
      filter: all ? { all: true } : { surface: surface ?? null, workspace: workspace ?? null, ...(includeArchived ? { includeArchived: true } : {}) },
      archiveRetentionDays: this.domain.getArchiveRetentionDays(),
      archivedCount,
      policy: this.domain.getAutoRoutePolicy(),
      pools,
      routerSessions: routerData.filteredRouterSessions,
      routerSelfTokenUsage: routerData.routerSelfTokenUsage,
      workerPoolTokenUsage: routerData.workerPoolTokenUsage,
      totalTokenUsage: routerData.totalTokenUsage,
      tickets: tickets.map(ticket => ({ ...ticket, foregroundRevision: revisions.get(ticket.id) ?? 0 })),
      attentions,
      leases: this.domain.store.listLeases().filter(l => ticketById.has(l.ticketId)),
      workspaces: normalizedWorkspace && !all ? [normalizedWorkspace] : [...new Set([
        ...allTickets.map(ticket => ticket.workspace),
        ...routerData.allRouterSessions.map(session => session.workspace),
      ])],
      outbox: this.recentOutbox(allTickets).filter(item => all || (item.ticketId
        ? ticketById.has(item.ticketId)
        : (!surface || item.channel.source === 'local:'+surface) &&
          (!sessionChannel || item.channel.thread === sessionChannel.clientSessionId) &&
          (!normalizedWorkspace || item.channel.address.workspace === normalizedWorkspace))),
      ...(recentWatchdogDiagnoses.length > 0 ? { recentWatchdogDiagnoses } : {}),
      ...(routerData.watchdogTokenUsage ? { watchdogTokenUsage: routerData.watchdogTokenUsage } : {}),
    }
  }

  private projectAttentionForView(
    att: ReturnType<Domain['store']['listPendingAttentions']>[number],
    opts: {
      readonly ticketById: ReadonlyMap<string, TicketSummaryView>
      readonly revisions: ReadonlyMap<string, number>
      readonly normalizedWorkspace: string | undefined
      readonly sessionChannel: ChannelContext | undefined
      readonly all: boolean
    },
  ): Record<string, unknown> | null {
    if (!att.assignmentId.startsWith('ambiguous-event:')) {
      const ticket = opts.ticketById.get(att.ticketId)
      if (!ticket) return null
      return { ...att, ticketTitle: ticket.title, poolKey: ticket.poolKey, surface: ticket.surface, workspace: ticket.workspace }
    }
    const eventId = att.assignmentId.slice('ambiguous-event:'.length)
    const ambig = this.domain.store.getDoc<AmbiguousEventDoc>('ambiguous_event', eventId)
    if (
      !ambig
      || (ambig.status !== 'pending' && ambig.status !== 'deferred')
      || this.domain.isEventRetracted(eventId)
      || this.domain.isEventHandled(eventId)
    ) {
      return null
    }
    if (
      opts.normalizedWorkspace !== undefined
      && ambig.workspace
      && !isNoWorkspace(ambig.workspace)
      && ambig.workspace !== opts.normalizedWorkspace
    ) {
      return null
    }
    const liveRows = this.domain.getAmbiguousLiveCandidates(ambig)
    const visibleRows = liveRows.filter(r => {
      if (!opts.ticketById.has(r.id)) return false
      if (opts.all) return true
      const scope = opts.normalizedWorkspace ?? r.workspaceDir
      return this.domain.canReadReference(r.id, scope, opts.sessionChannel)
    })
    if (visibleRows.length === 0) return null
    const lead = opts.ticketById.get(visibleRows[0]!.id)!
    const ambiguousCandidates = visibleRows.map(r => {
      const view = opts.ticketById.get(r.id)!
      return {
        ticketId: r.id,
        title: view.title,
        status: view.status,
        surface: r.surface,
        clientSessionId: r.clientSessionId,
        poolKey: view.poolKey,
        foregroundRevision: opts.revisions.get(r.id) ?? 0,
        ...(opts.sessionChannel
          ? { heldByCaller: r.surface === opts.sessionChannel.surface && r.clientSessionId === opts.sessionChannel.clientSessionId }
          : {}),
      }
    })
    const redacted = visibleRows.length < liveRows.length || liveRows.length < ambig.candidateTicketIds.length
    const options = [...visibleRows.map(r => `转入 ${r.id}`), '暂不处理', '忽略事件']
    const prompt = redacted
      ? `[多义事件待澄清] event:${eventId} (${ambig.threadKey}) 涉及当前有权候选工单 (${visibleRows.map(r => r.id).join(', ')})，请确认目标工单或暂缓/忽略`
      : att.prompt
    return {
      ...att,
      ticketId: lead.id,
      ticketTitle: lead.title,
      poolKey: lead.poolKey,
      surface: lead.surface,
      workspace: lead.workspace,
      prompt,
      options,
      ambiguous: true,
      ambiguousEventId: eventId,
      ambiguousCandidates,
    }
  }

  private collectHeartbeatAttentions(
    tickets: readonly TicketSummaryView[],
    workspace: string,
    sessionChannel?: ChannelContext,
  ): Array<{ readonly id: string; readonly ticketId: string; readonly title: string; readonly kind: string; readonly prompt: string; readonly options: readonly string[] | null; readonly workspace: string; readonly foregroundRevision: number; readonly deferred?: boolean }> {
    const ticketById = new Map(tickets.map(t => [t.id, t]))
    const revisions = this.domain.store.foregroundRevisions()
    const seenIds = new Set<string>()
    const chanKey = sessionChannel ? `${sessionChannel.surface}:${sessionChannel.clientSessionId}` : null
    const result: Array<{ readonly id: string; readonly ticketId: string; readonly title: string; readonly kind: string; readonly prompt: string; readonly options: readonly string[] | null; readonly workspace: string; readonly foregroundRevision: number; readonly deferred?: boolean }> = []
    for (const pending of this.domain.store.listPendingAttentions()) {
      const projected = this.projectAttentionForView(pending, {
        ticketById,
        revisions,
        normalizedWorkspace: workspace,
        sessionChannel,
        all: false,
      })
      if (!projected) continue
      const keyId = pending.assignmentId.startsWith('ambiguous-event:') ? pending.assignmentId : pending.id
      if (seenIds.has(keyId)) continue
      seenIds.add(keyId)
      const resp = pending.response as { deferred?: boolean; deferredChannels?: readonly string[] } | null
      const deferred = Array.isArray(resp?.deferredChannels)
        ? resp.deferredChannels.includes('*') || (chanKey !== null && resp.deferredChannels.includes(chanKey))
        : resp?.deferred === true
      const projectedTicketId = String(projected.ticketId)
      result.push({
        id: String(projected.id),
        ticketId: projectedTicketId,
        title: String(projected.ticketTitle ?? ticketById.get(projectedTicketId)?.title ?? projectedTicketId),
        kind: String(projected.kind),
        prompt: String(projected.prompt),
        options: Array.isArray(pending.options) ? pending.options : null,
        workspace: String(projected.workspace ?? workspace),
        foregroundRevision: revisions.get(projectedTicketId) ?? 0,
        ...(deferred ? { deferred: true } : {}),
      })
    }
    return result
  }

  private buildPools(allTickets: readonly TicketSummaryView[] = this.domain.listSummaries({ all: true })) {
    const settings = this.domain.getSettings()
    return EXECUTION_POOL_KEYS.map((poolKey: ExecutionPoolKey) => {
      const poolTickets = allTickets.filter(t => resolveEffectiveExecutionPool(t.poolKey) === poolKey)
      const legacyDrainingCount = poolKey === 'agy-cli'
        ? poolTickets.filter(t => t.poolKey === 'agy-app' && t.holdsSlot).length
        : 0
      return {
        poolKey,
        maxWorkers: settings.pools[poolKey].maxWorkers,
        activeSlots: poolTickets.filter(t => t.holdsSlot).length,
        queuedCount: poolTickets.filter(t => t.status === 'queued').length,
        rateLimited: this.domain.isPoolRateLimited(poolKey),
        legacyDrainingCount,
        quotaScope: 'local_slots_only' as const,
        tokenUsage: aggregateTokenUsage(poolTickets.map(t => t.tokenUsage)),
      }
    })
  }

  private recentOutbox(allTickets: readonly TicketSummaryView[] = this.domain.listSummaries({ all: true })): OutboxRecord[] {
    const idByCoreId = new Map(allTickets.map(ticket => [ticket.coreId, ticket.id]))
    return this.domain.store.listRecentOutbox(RECENT_OUTBOX_LIMIT).map(item => (
      item.ticketId !== undefined ? { ...item, ticketId: idByCoreId.get(item.ticketId) ?? item.ticketId } : item
    ))
  }

  private evaluateWaitTargets(
    reg: Pick<WaitRegistration, 'ticketIds' | 'surface' | 'clientSessionId' | 'workspace'>,
  ): {
    readonly wake: boolean
    readonly wokenBy: WaitWakeReason
    readonly settled: boolean
    readonly remainingActiveIds: readonly string[]
    readonly tickets: readonly TicketSummaryView[]
    readonly attentions: readonly Record<string, unknown>[]
    readonly outbox: readonly OutboxRecord[]
  } {
    const allTickets = this.domain.listSummaries({ all: true })
    const terminalOrPaused = new Set<TicketStatus>(['completed', 'failed', 'cancelled', 'paused', 'needs_reconcile'])
    const blockedUpstream = new Set<TicketStatus>(['failed', 'cancelled', 'paused', 'needs_reconcile'])
    const idSet = reg.ticketIds?.length ? new Set(reg.ticketIds.map(id => id.toUpperCase())) : null
    const targets = allTickets.filter(t => {
      if (reg.surface && t.surface !== reg.surface) return false
      if (reg.clientSessionId && t.clientSessionId !== reg.clientSessionId) return false
      if (reg.workspace && t.workspace !== reg.workspace) return false
      return idSet ? idSet.has(t.id) : !terminalOrPaused.has(t.status)
    })


    const targetById = new Map(targets.map(t => [t.id, t]))
    const ticketById = new Map(allTickets.map(t => [t.id, t]))
    const revisions = this.domain.store.foregroundRevisions()
    const waitChannel: ChannelContext | undefined = reg.surface && reg.clientSessionId
      ? { surface: reg.surface, clientSessionId: reg.clientSessionId }
      : undefined
    const seenWaitAttIds = new Set<string>()
    const seenWaitAmbig = new Set<string>()
    const pendingAttentions: Array<Record<string, unknown>> = []
    for (const att of this.domain.store.listPendingAttentions()) {
      if (att.assignmentId.startsWith('ambiguous-event:')) {
        if (seenWaitAmbig.has(att.assignmentId)) continue
        const resp = att.response as { deferred?: boolean; deferredChannels?: readonly string[] } | null
        const waitChanKey = waitChannel ? `${waitChannel.surface}:${waitChannel.clientSessionId}` : null
        const isDeferredForWaiter = Array.isArray(resp?.deferredChannels)
          ? (resp.deferredChannels.includes('*') || (waitChanKey ? resp.deferredChannels.includes(waitChanKey) : resp?.deferred === true))
          : resp?.deferred === true
        if (isDeferredForWaiter) continue
        const projected = this.projectAttentionForView(att, {
          ticketById: targetById,
          revisions,
          normalizedWorkspace: reg.workspace,
          sessionChannel: waitChannel,
          all: !reg.surface && !reg.workspace,
        })
        if (!projected) continue
        seenWaitAmbig.add(att.assignmentId)
        pendingAttentions.push(projected)
        continue
      }
      if (seenWaitAttIds.has(att.id)) continue
      const targetTicket = targetById.get(att.ticketId)
      if (!targetTicket) continue
      seenWaitAttIds.add(att.id)
      pendingAttentions.push({ ...att, poolKey: targetTicket.poolKey, surface: targetTicket.surface, workspace: targetTicket.workspace })
    }
    const remainingActiveIds = targets.filter(t => !terminalOrPaused.has(t.status)).map(t => t.id)
    const outbox = this.recentOutbox(allTickets).filter(
      item => item.ticketId ? targets.some(t => t.id === item.ticketId) :
        !!reg.surface && !!reg.clientSessionId && !!reg.workspace &&
        item.channel.source === 'local:'+reg.surface && item.channel.thread === reg.clientSessionId &&
        item.channel.address.workspace === reg.workspace,
    )

    const basePayload = {
      remainingActiveIds,
      tickets: targets,
      attentions: pendingAttentions,
      outbox,
    }

    if (targets.length === 0) {
      return { wake: true, wokenBy: 'empty', settled: true, ...basePayload }
    }
    if (pendingAttentions.length > 0) {
      return { wake: true, wokenBy: 'attention', settled: false, ...basePayload }
    }
    if (remainingActiveIds.length === 0) {
      return { wake: true, wokenBy: 'settled', settled: true, ...basePayload }
    }
    const anyFailedOrReconcile = targets.some(t => t.status === 'failed' || t.status === 'needs_reconcile')
    const allRemainingDepBlocked = targets
      .filter(t => !terminalOrPaused.has(t.status))
      .every(t => t.dependencies.some(depId => {
        const upstream = ticketById.get(depId)
        return upstream !== undefined && blockedUpstream.has(upstream.status)
      }))
    if (anyFailedOrReconcile || allRemainingDepBlocked) {
      return { wake: true, wokenBy: 'blocked', settled: false, ...basePayload }
    }
    return { wake: false, wokenBy: 'timeout', settled: false, ...basePayload }
  }

  private resolveWaiter(reg: WaitRegistration, wokenBy: WaitWakeReason, evaluated?: ReturnType<CoordinatorServer['evaluateWaitTargets']>): void {
    if (reg.settled) return
    reg.settled = true
    clearTimeout(reg.timer)
    this.waitQueue.delete(reg)
    const snapshot = evaluated ?? this.evaluateWaitTargets(reg)
    const payload = {
      wokenBy,
      settled: wokenBy === 'settled' || wokenBy === 'empty',
      remainingActiveIds: snapshot.remainingActiveIds,
      attentions: snapshot.attentions,
      tickets: snapshot.tickets.map(compactTicketForRouter),
      outbox: compactOutboxForRouter(snapshot.outbox, 6),
    }
    reg.resolve({
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    })
  }

  private evaluateWaiters(): void {
    for (const reg of [...this.waitQueue]) {
      const evaluated = this.evaluateWaitTargets(reg)
      if (evaluated.wake) {
        this.resolveWaiter(reg, evaluated.wokenBy, evaluated)
      }
    }
  }

  private wakeAllWaiters(reason: WaitWakeReason): void {
    for (const reg of [...this.waitQueue]) {
      this.resolveWaiter(reg, reason)
    }
  }

  private parseTakeoverScope(rawScope: unknown): 'ticket' | 'project' | 'pool' | undefined {
    if (rawScope === undefined) return undefined
    if (rawScope === 'ticket' || rawScope === 'project' || rawScope === 'pool') return rawScope
    throw new Error(`接管范围 scope 无效：${String(rawScope)}`)
  }

  private parseTakeoverTicketIds(rawTicketIds: unknown, rawId: unknown): string[] | undefined {
    let fromId: string | undefined
    if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
      const normalized = String(rawId).trim().toUpperCase()
      if (!/^T-\d+$/.test(normalized)) {
        throw new Error(`工单编号无效: ${String(rawId)}`)
      }
      fromId = normalized
    }
    if (rawTicketIds !== undefined) {
      if (!Array.isArray(rawTicketIds)) {
        throw new Error('ticketIds 必须为工单编号数组')
      }
      const normalized: string[] = []
      const seen = new Set<string>()
      for (const entry of rawTicketIds) {
        if (typeof entry !== 'string' || !/^T-\d+$/i.test(entry.trim())) {
          throw new Error(`工单编号无效: ${String(entry)}`)
        }
        const upper = entry.trim().toUpperCase()
        if (!seen.has(upper)) {
          seen.add(upper)
          normalized.push(upper)
        }
      }
      if (fromId !== undefined && (normalized.length !== 1 || normalized[0] !== fromId)) {
        throw new Error('接管参数冲突：id 与 ticketIds 不一致')
      }
      return normalized
    }
    return fromId !== undefined ? [fromId] : undefined
  }

  private async handleForeground(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyRouterAuth(req, res)) return
    if (req.method !== 'POST') return sendJson(res, 405, { error: '前台操作需要 POST' })
    try {
      const body = asObj(await readJsonBody(req))
      if (
        body.confirmNoActiveExecution === true
        || body.assignmentId !== undefined
        || body.ackDirtyLease !== undefined
        || body.generation !== undefined
      ) {
        throw new Error('人工核销请通过独立管理员 CLI 执行')
      }
      const surface = parsePoolKey(body.surface, 'surface')
      const clientSessionId = typeof body.clientSessionId === 'string' ? body.clientSessionId.trim() : ''
      if (!clientSessionId || this.domain.store.isKnownWorkerHostSessionId(clientSessionId)) {
        throw new Error('缺少有效前台会话或目录')
      }
      if (body.workspace !== undefined && body.workspace !== null && (typeof body.workspace !== 'string' || !body.workspace.trim())) {
        throw new Error('接管工作区不能为空')
      }
      if (body.callerWorkspace !== undefined && body.callerWorkspace !== null && (typeof body.callerWorkspace !== 'string' || !body.callerWorkspace.trim())) {
        throw new Error('调用方工作区不能为空')
      }
      const explicitWorkspace = typeof body.workspace === 'string' && body.workspace.trim()
        ? this.domain.normalizeWorkspaceScope(body.workspace)
        : undefined
      const callerWorkspace = typeof body.callerWorkspace === 'string' && body.callerWorkspace.trim()
        ? this.domain.normalizeWorkspaceScope(body.callerWorkspace)
        : undefined

      if (body.action === 'takeover') {
        const scope = this.parseTakeoverScope(body.scope)
        const ticketIds = this.parseTakeoverTicketIds(body.ticketIds, body.id)
        if (body.allowAllWorkspaces !== undefined && typeof body.allowAllWorkspaces !== 'boolean') {
          throw new Error('allowAllWorkspaces 必须为布尔值')
        }
        const singleTicket = ticketIds?.length === 1 ? this.domain.store.getTicketIndex(ticketIds[0]!) : undefined
        const newModel = parseOptionalModel(body.newModel)
        const newReasoningEffort = parseOptionalEffort(body.newReasoningEffort)
        const lockNewModel = typeof body.lockNewModel === 'boolean' ? body.lockNewModel : undefined
        const expectedRevision = parseOptionalNonNegativeInt(body.foregroundRevision)
        const isCrossTakeover = body.crossSystem === true
          || scope !== undefined
          || body.sourcePool !== undefined
          || newModel !== undefined
          || newReasoningEffort !== undefined
          || lockNewModel !== undefined
          || body.allowAllWorkspaces === true
          || (ticketIds !== undefined && ticketIds.length !== 1)
          || (singleTicket !== undefined && surface !== singleTicket.surface)
        if (isCrossTakeover) {
          if (body.allowAllWorkspaces !== true && scope !== 'ticket' && !explicitWorkspace && !callerWorkspace) {
            throw new Error('缺少有效前台会话或目录')
          }
          const filterWorkspace = explicitWorkspace ?? (body.allowAllWorkspaces === true || scope === 'ticket' ? undefined : callerWorkspace)
          if (singleTicket && filterWorkspace && singleTicket.workspaceDir !== filterWorkspace) {
            throw new Error('前台与工单范围不匹配')
          }
          const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId.trim() : randomUUID()
          const batch = await this.domain.takeOverExecution({
            opId,
            targetSurface: surface,
            targetSessionId: clientSessionId,
            ...(filterWorkspace ? { workspace: filterWorkspace } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(ticketIds !== undefined ? { ticketIds } : {}),
            ...(body.sourcePool !== undefined ? { sourcePool: parseExecutionPoolKey(body.sourcePool, 'sourcePool') } : {}),
            ...(body.allowAllWorkspaces === true ? { allowAllWorkspaces: true } : {}),
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(newModel !== undefined ? { newModel } : {}),
            ...(newReasoningEffort !== undefined ? { newReasoningEffort } : {}),
            ...(lockNewModel !== undefined ? { lockNewModel } : {}),
          }, this.adapters)
          this.outboxRelay.releaseTransferred(batch.items.flatMap(item => item.movedOutboxIds ?? []))
          this.drainOutbox()
          this.notifyPendingAttentions(batch.items.map(item => item.ticketId))
          void this.scheduleDispatch()
          this.notifyChange('ticket.controlled', { takeover: batch })
          return sendJson(res, 200, batch)
        }
        const workspace = explicitWorkspace ?? callerWorkspace
        if (!workspace) throw new Error('缺少有效前台会话或目录')
        const id = ticketIds?.[0] ?? ''
        if (!/^T-\d+$/.test(id)) throw new Error('缺少有效工单编号')
        const ticket = this.domain.store.getTicketIndex(id)
        if (!ticket || ticket.workspaceDir !== workspace || surface !== ticket.surface) {
          throw new Error('前台与工单范围不匹配')
        }
        const expected = body.foregroundRevision
        if (typeof expected !== 'number' || !Number.isSafeInteger(expected)) throw new Error('请指定前台版本')
        const useWorkbench = body.workbenchIdentity && typeof body.workbenchIdentity === 'object'
          && Array.isArray(body.projectMappings)
        const change = useWorkbench
          ? takeOverWorkbenchForeground(this.domain.store, body.projectMappings as readonly ProjectMapping[], {
              ticketId: id,
              identity: body.workbenchIdentity as WorkbenchIdentity,
              expectedRevision: expected,
            })
          : this.domain.store.takeOverTicket(id, surface, workspace, clientSessionId, expected)
        this.outboxRelay.releaseTransferred(change.moved)
        this.drainOutbox()
        const ticketView = this.domain.get(id)
        this.notifyChange('ticket.controlled', { ticket: ticketView })
        return sendJson(res, 200, {
          id,
          foregroundRevision: change.revision,
          pending: change.moved.length,
          ...(useWorkbench ? {
            systemTurn: buildWorkbenchSystemTurn({
              eventId: `takeover:${id}:${change.revision}`,
              ticketId: id,
              summary: ticketView?.summary ?? `前台已接管至 ${clientSessionId}`,
              foregroundRevision: change.revision,
            }),
          } : {}),
        })
      }

      const workspace = explicitWorkspace ?? callerWorkspace
      if (!workspace) throw new Error('缺少有效前台会话或目录')
      const id = String(body.id ?? '').toUpperCase()
      if (!/^T-\d+$/.test(id)) throw new Error('缺少有效前台、工单或目录')
      const ticket = this.domain.store.getTicketIndex(id)
      if (!ticket || ticket.workspaceDir !== workspace || surface !== ticket.surface) {
        throw new Error('前台与工单范围不匹配')
      }
      this.checkForeground(id, { surface, clientSessionId }, body.foregroundRevision)
      if (body.action === 'trial') {
        const started = await this.domain.startTrial({
          id, opId: String(body.opId ?? ''), channel: { surface, clientSessionId }, workspace,
          reportRef: String(body.reportRef ?? ''), instructions: String(body.instructions ?? ''),
          foregroundRevision: Number(body.foregroundRevision ?? 0), authorized: body.authorized === true,
          ...(typeof body.preauthId === 'string' && body.preauthId.trim() ? { preauthId: body.preauthId.trim() } : {}),
        })
        await this.scheduleDispatch()
        return sendJson(res, 200, compactTicketForRouter(started))
      }
      if (body.action !== 'pause' && body.action !== 'cancel' && body.action !== 'resume') throw new Error('无效前台操作')
      const opId = typeof body.opId === 'string' && body.opId.trim() ? body.opId : randomUUID()
      const result = this.domain.control({ opId, id, action: body.action })
      if (body.action === 'resume') await this.scheduleDispatch()
      else await this.scheduleControls()
      this.notifyChange('ticket.controlled', { ticket: this.domain.get(id) })
      sendJson(res, 200, { id, opId, status: this.domain.get(id)?.status ?? result.status })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private checkForeground(id: string, channel: ChannelContext | undefined, expected: unknown): void {
    const row = this.domain.store.getTicketIndex(id)
    if (!row) throw new Error('工单不存在')
    const revision = this.domain.store.foregroundRevision(row.id)
    if (channel && (channel.surface !== row.surface || channel.clientSessionId !== row.clientSessionId)) {
      throw new Error('当前前台不持有该工单，请显式接管')
    }
    if ((revision > 0 || expected !== undefined) && (!channel || expected !== revision)) throw new Error('前台版本已变化，请核对当前持有者')
  }

  private buildResidentRouterSession(envelope: TurnEnvelope): RouterSession {
    if (envelope.kind === 'external_source') {
      return {
        id: 'resident-router-external',
        multiplexed: false,
        explicitClientSession: false,
        workspaceBound: true,
        residentRouter: true,
        defaultWorkspace: envelope.workspace,
        sseClients: new Set(),
      }
    }
    return {
      id: `resident-router:${envelope.surface}:${envelope.clientSessionId}`,
      multiplexed: false,
      explicitClientSession: true,
      boundSurface: envelope.surface,
      workspaceBound: true,
      residentRouter: true,
      channel: { surface: envelope.surface, clientSessionId: envelope.clientSessionId },
      defaultWorkspace: envelope.workspace,
      sseClients: new Set(),
    }
  }

  private async executeResidentRouterTool(params: Record<string, unknown>, req?: IncomingMessage) {
    const tokenHeader = typeof req?.headers[RESIDENT_ROUTER_TOKEN_HEADER] === 'string'
      ? req.headers[RESIDENT_ROUTER_TOKEN_HEADER].trim()
      : ''
    if (tokenHeader && !this.residentRouter.verifyActiveTurnToken(tokenHeader)) {
      throw new Error('Resident Router 回合凭证已失效或不在活跃回合中')
    }
    const boundTurn = this.residentRouter.getActiveTurnBinding()
    if (!boundTurn) {
      throw new Error('当前没有活跃的 Resident Router 单轮信封')
    }
    const name = typeof params.name === 'string' ? params.name : ''
    const rawArgs = asObj(params.arguments)
    const enforcedArgs = applyTurnEnvelopeToToolArgs(boundTurn.envelope, name, rawArgs, boundTurn.text)
    const session = this.buildResidentRouterSession(boundTurn.envelope)
    const res = await this.executeRouterTool(session, { ...params, name, arguments: enforcedArgs }, req)
    this.residentRouter.recordAppliedToolOp(name, enforcedArgs, res, boundTurn)
    return res
  }

  private async invokeToolForResidentRouter(name: string, args: Record<string, unknown>, envelope: TurnEnvelope) {
    const enforcedArgs = applyTurnEnvelopeToToolArgs(envelope, name, args, this.residentRouter.getActiveTurnText())
    const session = this.buildResidentRouterSession(envelope)
    return await this.executeRouterTool(session, { name, arguments: enforcedArgs })
  }

  private normalizeRouterWorkspace(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed || isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
    try {
      return this.domain.normalizeWorkspaceScope(trimmed)
    } catch {
      return resolvePath(trimmed)
    }
  }

  private registerWindowForRouterTurn(req: ResidentRouterTurnRequest): {
    readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
    readonly ackIds: readonly string[]
    readonly snapshot: ResidentRouterContextSnapshot
    readonly isWorker: boolean
  } {
    const { surface, clientSessionId } = req
    if (
      clientSessionId.startsWith('cli-')
      || clientSessionId.startsWith('bridge-')
      || this.domain.store.isKnownWorkerHostSessionId(clientSessionId)
      || this.residentRouter.isActiveResidentSession(clientSessionId)
    ) {
      return {
        deliveredOutbox: [],
        ackIds: [],
        snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
        isWorker: true,
      }
    }
    const workspace = this.normalizeRouterWorkspace(req.workspace)
    const candidateWorkspaces: string[] = [workspace]
    if (!isNoWorkspace(workspace) && Array.isArray(req.workspaces)) {
      for (const item of req.workspaces) {
        if (candidateWorkspaces.length >= 16) break
        if (typeof item !== 'string' || !item.trim()) continue
        const normalized = this.normalizeRouterWorkspace(item)
        if (isNoWorkspace(normalized)) continue
        if (!candidateWorkspaces.includes(normalized)) candidateWorkspaces.push(normalized)
      }
    }
    const candidateSet = new Set(candidateWorkspaces)
    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    const nowIso = new Date().toISOString()
    this.domain.store.upsertRouterSession({
      surface,
      clientSessionId,
      workspaceDir: workspace,
      status: 'active',
      transcriptPath: req.transcriptPath ?? existing?.transcriptPath ?? null,
      title: req.text.trim().slice(0, 120) || existing?.title || null,
      baselineUsage: existing?.baselineUsage ?? null,
      tokenUsage: existing?.tokenUsage ?? null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    })
    const allSurfaceTickets = this.domain.listSummaries({ surface })
    const allHeldRows = this.domain.store.listTicketIndices({ surface })
      .filter(row => row.clientSessionId === clientSessionId && candidateSet.has(row.workspaceDir))
    const heldIdsByWorkspace = new Map<string, Set<string>>()
    for (const row of allHeldRows) {
      let bucket = heldIdsByWorkspace.get(row.workspaceDir)
      if (!bucket) {
        bucket = new Set<string>()
        heldIdsByWorkspace.set(row.workspaceDir, bucket)
      }
      bucket.add(row.id)
      bucket.add(row.coreId)
    }
    const sessionTickets = allSurfaceTickets.filter(t => t.clientSessionId === clientSessionId && candidateSet.has(t.workspace))
    const activeTickets = sessionTickets
      .filter(t => !['completed', 'cancelled', 'failed'].includes(t.status))
      .slice(-6)
      .map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        mode: t.mode,
        workspace: t.workspace,
        foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
        ...(t.waitReason ? { waitReason: truncateText(t.waitReason, 160) } : {}),
      }))
    const recentTerminalTickets = sessionTickets
      .filter(t => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
      .sort((a, b) => {
        const cmp = b.updatedAt.localeCompare(a.updatedAt)
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id)
      })
      .slice(0, 3)
      .map(t => {
        const rawSummary = t.summary ?? t.waitReason ?? (t.status === 'cancelled' ? '已取消' : null)
        return {
          id: t.id,
          title: t.title,
          status: t.status,
          workspace: t.workspace,
          foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
          summary: rawSummary ? sanitizeCompactSummary(rawSummary, 160) : null,
          updatedAt: t.updatedAt,
        }
      })
    const authorizedWorkspaces = [
      workspace,
      ...candidateWorkspaces.filter(ws => ws !== workspace && heldIdsByWorkspace.has(ws)),
    ]
    const seenAttIds = new Set<string>()
    const pendingAttentions: Array<{
      readonly id: string
      readonly ticketId: string
      readonly title: string
      readonly kind: string
      readonly prompt: string
      readonly options: readonly string[] | null
      readonly workspace: string
      readonly foregroundRevision: number
      readonly deferred?: boolean
    }> = []
    for (const ws of authorizedWorkspaces) {
      const wsTickets = sessionTickets.filter(t => t.workspace === ws)
      for (const att of this.collectHeartbeatAttentions(wsTickets, ws, { surface, clientSessionId })) {
        if (seenAttIds.has(att.id)) continue
        seenAttIds.add(att.id)
        pendingAttentions.push(att)
      }
    }
    const allIndexRows = this.domain.store.listTicketIndices()
    const idByCoreId = new Map(allIndexRows.map(t => [t.coreId, t.id]))
    const titleByTicketId = new Map(allIndexRows.map(t => [t.id, t.title]))
    const deliveredOutbox: HeartbeatOutboxItem[] = []
    for (const ws of authorizedWorkspaces) {
      const batch = this.outboxRelay.consumeForHeartbeat(
        surface,
        clientSessionId,
        idByCoreId,
        ws,
        'explicit',
        {
          allowedTicketIds: heldIdsByWorkspace.get(ws) ?? new Set<string>(),
          requireOwnedTicket: ws !== workspace,
          titleByTicketId,
        },
      )
      deliveredOutbox.push(...batch)
    }
    const ackIds = deliveredOutbox.map(item => item.ackId).filter(Boolean)
    return {
      deliveredOutbox,
      ackIds,
      snapshot: { activeTickets, recentTerminalTickets, pendingAttentions },
      isWorker: false,
    }
  }

  private async handleRouterTurn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Router turn 端点仅接受 POST' })
      return
    }
    if (!this.verifyRouterAuth(req, res)) return
    if (this.stopped) {
      sendJson(res, 503, { error: 'Coordinator 正在停机' })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const obj = asObj(body)
    let surface: PoolKey
    try {
      surface = parsePoolKey(obj.surface, 'surface')
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const clientSessionId = typeof obj.clientSessionId === 'string' ? obj.clientSessionId.trim() : ''
    if (!clientSessionId) {
      sendJson(res, 400, { error: 'clientSessionId 不能为空' })
      return
    }
    const text = typeof obj.text === 'string' ? obj.text : ''
    const workspace = typeof obj.workspace === 'string' && obj.workspace.trim()
      ? obj.workspace.trim()
      : NO_WORKSPACE_SCOPE
    const workspaces = Array.isArray(obj.workspaces)
      ? obj.workspaces.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : undefined
    const softTimeoutMs = typeof obj.softTimeoutMs === 'number' && Number.isFinite(obj.softTimeoutMs) && obj.softTimeoutMs >= 20
      ? Math.min(25_000, Math.trunc(obj.softTimeoutMs))
      : undefined
    this.recordAgyAppEndpoint(surface, clientSessionId, obj.lsEndpoint)
    const result = await this.residentRouter.handleTurn({
      surface,
      clientSessionId,
      workspace,
      ...(workspaces ? { workspaces } : {}),
      text,
      ...(typeof obj.transcriptPath === 'string' && obj.transcriptPath.trim() ? { transcriptPath: obj.transcriptPath.trim() } : {}),
      ...(typeof obj.triggerId === 'string' && obj.triggerId.trim() ? { triggerId: obj.triggerId.trim() } : {}),
      ...(obj.requireOutboxAck === true ? { requireOutboxAck: true } : {}),
      ...(softTimeoutMs !== undefined ? { softTimeoutMs } : {}),
    })
    sendJson(res, 200, result)
  }

  private async handleRouterHeartbeat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Heartbeat 端点仅接受 POST' })
      return
    }
    if (!this.verifyRouterAuth(req, res)) return
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const obj = asObj(body)
    let surface: PoolKey
    try {
      surface = parsePoolKey(obj.surface, 'surface')
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const clientSessionId = typeof obj.clientSessionId === 'string' ? obj.clientSessionId.trim() : ''
    if (!clientSessionId) {
      sendJson(res, 400, { error: 'clientSessionId 不能为空' })
      return
    }
    if (
      clientSessionId.startsWith('cli-')
      || clientSessionId.startsWith('bridge-')
      || this.domain.store.isKnownWorkerHostSessionId(clientSessionId)
      || this.residentRouter.isActiveResidentSession(clientSessionId)
    ) {
      sendJson(res, 200, {
        isWorker: true,
        policy: this.domain.getAutoRoutePolicy(),
        effectiveMode: 'passthrough',
        activeTickets: [],
        pendingAttentions: [],
        deliveredOutbox: [],
      })
      return
    }

    const normalizeHeartbeatWorkspace = (raw: string): string => {
      const trimmed = raw.trim()
      if (!trimmed || isNoWorkspace(trimmed)) return NO_WORKSPACE_SCOPE
      try {
        return this.domain.normalizeWorkspaceScope(trimmed)
      } catch {
        return resolvePath(trimmed)
      }
    }
    const rawWorkspace = typeof obj.workspace === 'string' && obj.workspace.trim()
      ? obj.workspace.trim()
      : NO_WORKSPACE_SCOPE
    const workspace = normalizeHeartbeatWorkspace(rawWorkspace)
    const primaryIsNoWorkspace = isNoWorkspace(workspace)
    const candidateWorkspaces: string[] = [workspace]
    if (!primaryIsNoWorkspace && Array.isArray(obj.workspaces)) {
      for (const item of obj.workspaces) {
        if (candidateWorkspaces.length >= 16) break
        if (typeof item !== 'string' || !item.trim()) continue
        const normalized = normalizeHeartbeatWorkspace(item)
        if (isNoWorkspace(normalized)) continue
        if (!candidateWorkspaces.includes(normalized)) candidateWorkspaces.push(normalized)
      }
    }
    const candidateSet = new Set(candidateWorkspaces)
    if (Array.isArray(obj.ackOutbox)) {
      const ids = obj.ackOutbox.filter((v): v is string => typeof v === 'string')
      const rawStages = obj.deliveryStages && typeof obj.deliveryStages === 'object'
        ? obj.deliveryStages as Record<string, unknown> : undefined
      let proof: DeliveryProof | undefined
      try {
        if (obj.deliveryProof !== undefined) {
          proof = parseDeliveryProof(obj.deliveryProof)
        }
        const acknowledged = this.outboxRelay.acknowledge(surface, clientSessionId, workspace, ids, {
          ...(proof ? { proof } : {}),
          ...(rawStages ? { rawStages } : {}),
        })
        sendJson(res, 200, { acknowledged })
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        const statusCode = msg.includes('跨工作区') || msg.includes('跨会话') ? 403 : 400
        sendJson(res, statusCode, { error: msg })
      }
      return
    }
    const status: 'active' | 'idle' = obj.status === 'active' ? 'active' : 'idle'
    const transcriptPath = typeof obj.transcriptPath === 'string' && obj.transcriptPath.trim()
      ? obj.transcriptPath.trim()
      : null
    const title = typeof obj.title === 'string' && obj.title.trim()
      ? obj.title.trim().slice(0, 120)
      : null
    const isSessionStart = obj.isSessionStart === true
    const nowIso = new Date().toISOString()
    this.recordAgyAppEndpoint(surface, clientSessionId, obj.lsEndpoint)

    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    const policy = this.domain.getAutoRoutePolicy()
    const resolvedPolicy = resolveSurfaceAutoRoute(policy, surface)
    const sessionKey = `${surface}\0${clientSessionId}`
    if (obj.isDirectTurn === true) this.directTurnSessions.add(sessionKey)
    else if (status === 'active') this.directTurnSessions.delete(sessionKey)
    const skipSelfUsage = obj.isDirectTurn === true || resolvedPolicy.effective === 'passthrough'
    const cumulativeUsage = skipSelfUsage
      ? null
      : this.sampleRouterSessionUsage({
          surface,
          clientSessionId,
          transcriptPath: transcriptPath ?? existing?.transcriptPath,
        })
    const baselineUsage = existing?.baselineUsage !== undefined && existing.baselineUsage !== null
      ? existing.baselineUsage
      : (isSessionStart || skipSelfUsage ? null : cumulativeUsage)
    const selfUsage = skipSelfUsage
      ? (existing?.tokenUsage ?? null)
      : (subtractTokenUsage(cumulativeUsage, baselineUsage) ?? existing?.tokenUsage ?? null)

    const changed = !existing
      || existing.status !== status
      || existing.workspaceDir !== workspace
      || (transcriptPath !== null && existing.transcriptPath !== transcriptPath)
      || !isSameTokenUsage(existing.tokenUsage, selfUsage)

    if (changed) {
      this.domain.store.upsertRouterSession({
        surface,
        clientSessionId,
        workspaceDir: workspace,
        status,
        transcriptPath: transcriptPath ?? existing?.transcriptPath ?? null,
        title: title ?? existing?.title ?? null,
        baselineUsage: baselineUsage ?? null,
        tokenUsage: selfUsage,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      })
      this.notifyChange('router.updated', { surface, clientSessionId, status })
    }

    const allSurfaceTickets = this.domain.listSummaries({ surface })
    const allHeldRows = this.domain.store.listTicketIndices({ surface })
      .filter(row => row.clientSessionId === clientSessionId && candidateSet.has(row.workspaceDir))
    const heldIdsByWorkspace = new Map<string, Set<string>>()
    for (const row of allHeldRows) {
      let bucket = heldIdsByWorkspace.get(row.workspaceDir)
      if (!bucket) {
        bucket = new Set<string>()
        heldIdsByWorkspace.set(row.workspaceDir, bucket)
      }
      bucket.add(row.id)
      bucket.add(row.coreId)
    }
    const allSessionSurfaceTickets = allSurfaceTickets.filter(t => t.clientSessionId === clientSessionId)
    const sessionTickets = allSessionSurfaceTickets.filter(t => candidateSet.has(t.workspace))
    const allActiveSessionTickets = sessionTickets.filter(t => !['completed', 'cancelled', 'failed'].includes(t.status))
    const inFlightCount = sessionTickets.filter(
      t => !['completed', 'failed', 'cancelled', 'needs_reconcile', 'paused'].includes(t.status),
    ).length
    const activeTickets = allActiveSessionTickets
      .slice(-6)
      .map(t => ({
        id: t.id,
        status: t.status,
        title: t.title,
        mode: t.mode,
        workspace: t.workspace,
        foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
      }))
    const activeTicketsTruncated = allActiveSessionTickets.length > 6
    const allTerminalSessionTickets = sessionTickets
      .filter(t => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
      .sort((a, b) => {
        const cmp = b.updatedAt.localeCompare(a.updatedAt)
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id)
      })
    const recentTerminalTickets = allTerminalSessionTickets
      .slice(0, 3)
      .map(t => {
        const rawSummary = t.summary ?? t.waitReason ?? (t.status === 'cancelled' ? '已取消' : null)
        return {
          id: t.id,
          title: t.title,
          status: t.status,
          workspace: t.workspace,
          foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
          summary: rawSummary ? sanitizeCompactSummary(rawSummary, 160) : null,
          updatedAt: t.updatedAt,
        }
      })
    const recentTerminalTicketsTruncated = allTerminalSessionTickets.length > 3

    const authorizedSessionWorkspaces = [
      workspace,
      ...candidateWorkspaces.filter(ws => ws !== workspace && heldIdsByWorkspace.has(ws)),
    ]
    const seenSessionAttIds = new Set<string>()
    const pendingAttentions: Array<{ readonly id: string; readonly ticketId: string; readonly title: string; readonly kind: string; readonly prompt: string; readonly workspace: string; readonly deferred?: boolean }> = []
    for (const ws of authorizedSessionWorkspaces) {
      const wsSessionTickets = sessionTickets.filter(t => t.workspace === ws)
      for (const att of this.collectHeartbeatAttentions(wsSessionTickets, ws, { surface, clientSessionId })) {
        if (seenSessionAttIds.has(att.id)) continue
        seenSessionAttIds.add(att.id)
        pendingAttentions.push(att)
      }
    }
    let hasBlockingAttention = pendingAttentions.some(att => att.deferred !== true)
    if (!hasBlockingAttention) {
      const extraSessionWorkspaces = [...new Set(
        allSessionSurfaceTickets
          .filter(t => isNoWorkspace(t.workspace) === primaryIsNoWorkspace && !authorizedSessionWorkspaces.includes(t.workspace))
          .map(t => t.workspace),
      )]
      for (const ws of extraSessionWorkspaces) {
        const wsTickets = allSessionSurfaceTickets.filter(t => t.workspace === ws)
        if (this.collectHeartbeatAttentions(wsTickets, ws, { surface, clientSessionId }).some(att => att.deferred !== true)) {
          hasBlockingAttention = true
          break
        }
      }
    }
    const rolloverTickets = !isNoWorkspace(workspace)
      ? allSurfaceTickets.filter(t =>
          t.workspace === workspace
          && t.clientSessionId !== clientSessionId
          && !['completed', 'cancelled', 'failed'].includes(t.status),
        )
      : []
    const workspaceActiveTickets = rolloverTickets
      .slice(-6)
      .map(t => ({
        id: t.id,
        status: t.status,
        title: t.title,
        mode: t.mode,
        workspace: t.workspace,
        foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id),
      }))
    const workspacePendingAttentions = this.collectHeartbeatAttentions(rolloverTickets, workspace)
    if (status === 'active') this.domain.claimEvents(workspace, {surface,clientSessionId})
    if (status === 'idle') {
      const flushWorkspaces = new Set(authorizedSessionWorkspaces.map(ws => outboxWorkspace(ws)))
      for (const session of this.sessions.values()) {
        if (session.whenIdle && session.channel?.surface === surface &&
            session.channel.clientSessionId === clientSessionId &&
            session.defaultWorkspace && flushWorkspaces.has(outboxWorkspace(session.defaultWorkspace))) {
          this.outboxRelay.flushPendingForSession(session)
        }
      }
      if (surface === 'agy-app') {
        for (const ws of authorizedSessionWorkspaces) {
          void this.outboxRelay.pushAgyAppOutboxIfIdle({ surface, clientSessionId }, ws).catch(() => {})
        }
      }
    }
    const deliveredOutbox: HeartbeatOutboxItem[] = status === 'active'
      ? (() => {
          const allIndexRows = this.domain.store.listTicketIndices()
          const idByCoreId = new Map(allIndexRows.map(t => [t.coreId, t.id]))
          const titleByTicketId = new Map(allIndexRows.map(t => [t.id, t.title]))
          const deliveryMode = obj.requireOutboxAck === true ? 'explicit' : res
          const collected: HeartbeatOutboxItem[] = []
          for (const ws of authorizedSessionWorkspaces) {
            const extraWs = ws !== workspace
            const allowedTicketIds = heldIdsByWorkspace.get(ws) ?? new Set<string>()
            const batch = this.outboxRelay.consumeForHeartbeat(
              surface,
              clientSessionId,
              idByCoreId,
              ws,
              deliveryMode,
              {
                allowedTicketIds,
                requireOwnedTicket: extraWs,
                titleByTicketId,
              },
            )
            collected.push(...batch)
          }
          return collected
        })()
      : []

    const related = new Map(allSurfaceTickets.filter(t => t.workspace === workspace && t.clientSessionId !== clientSessionId)
      .map(t => [t.coreId, t]))
    const unread = new Map<string, string>()
    if (!isNoWorkspace(workspace)) {
      for (const item of this.domain.store.listOutbox('pending')) {
        const t = item.ticketId ? related.get(item.ticketId) : undefined
        if (!t || item.kind !== 'reply' || item.channel.thread !== t.clientSessionId || item.channel.source !== 'local:' + surface) continue
        unread.set(t.coreId, item.text)
      }
    }
    const workspaceResults = [...unread].map(([key, body], index) => {
      const t = related.get(key)!
      const ref = {ticketId: t.id, status: t.status, ref: t.ref, foregroundRevision: t.foregroundRevision ?? this.domain.store.foregroundRevision(t.id)}
      return index < unread.size - 6 ? ref : {...ref, title: truncateText(t.title, 60), text: truncateText(body, 120)}
    })
    sendJson(res, 200, {
      isWorker: false,
      workspaceResults,
      policy,
      effectiveMode: resolvedPolicy.effective,
      activeTickets,
      activeTicketsTruncated,
      inFlightCount,
      recentTerminalTickets,
      recentTerminalTicketsTruncated,
      pendingAttentions,
      hasBlockingAttention,
      workspaceActiveTickets,
      workspacePendingAttentions,
      deliveredOutbox,
    })
  }

  private async handleEventsEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyRouterAuth(req, res)) return
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Events 端点仅接受 POST' })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const obj = asObj(body)
    try {
      const direct = typeof obj.thread === 'string' && /^local:T-\d+$/i.test(obj.thread.trim())
      if (direct) {
        const ticketId = String(obj.thread).trim().slice(6).toUpperCase()
        const ticket = this.domain.store.getTicketIndex(ticketId)
        if (ticket) {
          const channel = { surface: parsePoolKey(obj.surface, 'surface'), clientSessionId: String(obj.clientSessionId ?? '') }
          this.checkForeground(ticket.id, channel, obj.foregroundRevision)
        }
      }
      const result = ingestLocalSource(this.domain, obj) ?? this.domain.ingestEvent({
        opId: typeof obj.opId === 'string' && obj.opId.trim() ? obj.opId.trim() : randomUUID(),
        source: String(obj.source ?? ''),
        thread: String(obj.thread ?? ''),
        ...(typeof obj.workspace === 'string' ? { workspace: obj.workspace } : {}),
        text: String(obj.text ?? ''),
        ...(typeof obj.human === 'boolean' ? { human: obj.human } : {}),
        ...(typeof obj.actorId === 'string' ? { actorId: obj.actorId } : {}),
        ...(typeof obj.precheck === 'boolean' ? { precheck: obj.precheck } : {}),
        ...(typeof obj.offlineRouter === 'boolean' ? { offlineRouter: obj.offlineRouter } : {}),
        ...(obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? { metadata: obj.metadata as Record<string, unknown> }
          : {}),
      })
      if (obj.threadLifecycle && typeof obj.threadLifecycle === 'object' && !Array.isArray(obj.threadLifecycle)) {
        const lc = obj.threadLifecycle as Record<string, unknown>
        if (lc.outcome === 'merged' || lc.outcome === 'closed') {
          this.domain.threadClosed({
            opId: typeof lc.opId === 'string' && lc.opId.trim() ? lc.opId.trim() : `${result.eventRef}:lifecycle`,
            thread: result.threadKey,
            outcome: lc.outcome,
            at: typeof lc.at === 'string' && lc.at.trim() ? lc.at.trim() : new Date().toISOString(),
          })
        }
      }
      if (result.route === 'fast_path_direct' || this.domain.hasPendingReconcileWork()) {
        await this.scheduleDispatch()
      } else if (result.route === 'slow_path_router') {
        const policy = this.domain.getAutoRoutePolicy()
        const autoRouteEnabled = policy.defaultMode === 'auto-route'
          || POOL_KEYS.some(s => policy.surfaces[s] === 'auto-route')
        if (this.residentRouter.hasCustomHandler() || autoRouteEnabled) {
          void this.residentRouter.evaluateExternalEvent({
            sourceScope: `${String(obj.source ?? 'external')}:${result.threadKey}`,
            workspace: typeof obj.workspace === 'string' && obj.workspace.trim() ? obj.workspace.trim() : NO_WORKSPACE_SCOPE,
            eventRefs: [result.eventRef],
            text: String(obj.text ?? ''),
          }).catch(() => {})
        }
        this.drainOutbox()
      }
      this.notifyPendingAttentions(result.fanoutTicketIds.length ? result.fanoutTicketIds : undefined)
      const { eventRef, route, threadKey, fanoutTicketIds } = result
      this.notifyChange('event.ingested', { eventRef, route, threadKey, fanoutTicketIds })
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async handleThreadLifecycleEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyRouterAuth(req, res)) return
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Thread lifecycle 端点仅接受 POST' })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const obj = asObj(body)
    const action = typeof obj.action === 'string' ? obj.action.trim() : ''
    const thread = typeof obj.thread === 'string' ? obj.thread.trim() : ''
    const opId = typeof obj.opId === 'string' && obj.opId.trim() ? obj.opId.trim() : randomUUID()
    const at = typeof obj.at === 'string' && obj.at.trim() ? obj.at.trim() : new Date().toISOString()
    if (!thread) {
      sendJson(res, 400, { error: '缺少 thread 参数' })
      return
    }
    try {
      if (action === 'closed' || action === 'merged') {
        this.domain.threadClosed({ opId, thread, outcome: action, at })
        this.drainOutbox()
        await this.scheduleDispatch()
        this.notifyChange('thread.lifecycle', { thread, action, at })
        sendJson(res, 200, { ok: true, thread, action, at })
        return
      }
      if (action === 'reopened') {
        this.notifyChange('thread.lifecycle', { thread, action, at })
        sendJson(res, 200, { ok: true, thread, action, at })
        return
      }
      sendJson(res, 400, { error: `不支持的生命周期动作: ${action}` })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async handlePolicyEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyRouterAuth(req, res)) return
    if (req.method === 'GET') {
      sendJson(res, 200, { policy: this.domain.getAutoRoutePolicy() })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Policy 端点仅接受 GET/POST' })
      return
    }
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const obj = asObj(body)
    let patch: {
      defaultMode?: AutoRouteDecisionMode
      surface?: PoolKey
      mode?: AutoRouteMode
      resetSurfaces?: boolean
    }
    try {
      patch = {
        ...(obj.defaultMode !== undefined ? { defaultMode: parseAutoRouteDecisionMode(obj.defaultMode) } : {}),
        ...(obj.surface !== undefined ? { surface: parsePoolKey(obj.surface, 'surface') } : {}),
        ...(obj.mode !== undefined ? { mode: parseAutoRouteMode(obj.mode) } : {}),
        ...(typeof obj.resetSurfaces === 'boolean' ? { resetSurfaces: obj.resetSurfaces } : {}),
      }
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    try {
      const { policy: next, backup } = this.applyAutoRoutePolicyPatch(patch)
      sendJson(res, 200, { policy: next, backup })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private resolveBoundForegroundHolder(session: RouterSession, channel: ChannelContext | undefined): ChannelContext | undefined {
    const isSurfaceOnlyFilter = channel?.clientSessionId === session.id && !session.defaultWorkspace
    return isSurfaceOnlyFilter ? undefined : channel
  }

  private resolveExplicitCallerIdentity(
    session: RouterSession,
    args: Record<string, unknown>,
    purpose: string,
  ): { readonly channel: ChannelContext; readonly workspace?: string } {
    const { requestedSurface, requestedClient } = this.parseChannelArgs(args)
    const workspace = session.workspaceBound && session.defaultWorkspace ? session.defaultWorkspace : undefined
    if (session.multiplexed) {
      if (session.boundSurface !== undefined && requestedSurface !== undefined && requestedSurface !== session.boundSurface) {
        throw new Error(`会话已绑定 ${session.boundSurface}，禁止伪造切换至 ${requestedSurface}`)
      }
      const surface = requestedSurface ?? session.boundSurface
      if (!surface) {
        throw new Error(`多路复用会话${purpose}时必须显式提供 surface 与 clientSessionId`)
      }
      if (!requestedClient) {
        throw new Error(`多路复用会话${purpose}时必须显式提供 clientSessionId，禁止使用合成会话 ID`)
      }
      if (this.domain.store.isKnownWorkerHostSessionId(requestedClient)) {
        throw new Error(`${purpose}禁止使用后台 Worker 会话身份`)
      }
      return {
        channel: { surface, clientSessionId: requestedClient },
        ...(workspace !== undefined ? { workspace } : {}),
      }
    }
    if (!session.explicitClientSession || !session.channel) {
      throw new Error(`${purpose}必须使用已明确绑定 surface 与 clientSessionId 的前台会话，拒绝未绑定或仅 surface 会话`)
    }
    this.assertChannelConsistent(session.channel, requestedSurface, requestedClient)
    if (this.domain.store.isKnownWorkerHostSessionId(session.channel.clientSessionId)) {
      throw new Error(`${purpose}禁止使用后台 Worker 会话身份`)
    }
    return {
      channel: session.channel,
      ...(workspace !== undefined ? { workspace } : {}),
    }
  }

  private resolveAmbiguousCallerIdentity(
    session: RouterSession,
    args: Record<string, unknown>,
  ): { readonly channel: ChannelContext; readonly workspace?: string } {
    return this.resolveExplicitCallerIdentity(session, args, '处理多义事件')
  }

  private async executeRouterTool(session: RouterSession, params: Record<string, unknown>, req?: IncomingMessage) {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = asObj(params.arguments)

    if ((name === 'sa_status' || name === 'sa_open_panel') && args.workspace !== undefined &&
        args.workspace !== null && (typeof args.workspace !== 'string' || !args.workspace.trim())) {
      throw new Error('工作目录 不能为空')
    }
    if (['sa_control', 'sa_follow', 'sa_subscribe', 'sa_resolve_attention', 'sa_spawn_subtask'].includes(name)) {
      const resolveAtt = name === 'sa_resolve_attention'
        ? this.domain.store.getAttention(String(args.attentionId ?? ''))
        : undefined
      if (resolveAtt?.assignmentId.startsWith('ambiguous-event:')) {
        this.resolveAmbiguousCallerIdentity(session, args)
      } else if (name === 'sa_control' && args.confirmNoActiveExecution === true) {
        const caller = this.resolveExplicitCallerIdentity(session, args, '人工核销')
        const rawId = String(args.id ?? '').trim()
        const id = rawId && /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
        if (!id) throw new Error('sa_control 需要提供有效的工单编号')
        if (session.workspaceBound && session.defaultWorkspace && !this.domain.canReadReference(id, session.defaultWorkspace, caller.channel)) {
          throw new Error('目标不属于当前工作区')
        }
        this.checkForeground(id, caller.channel, args.foregroundRevision)
      } else {
        const channel = this.resolveSessionChannel(session, args)
        const holder = this.resolveBoundForegroundHolder(session, channel)
        const rawId = name === 'sa_resolve_attention'
          ? resolveAtt?.ticketId
          : String((name === 'sa_subscribe' ? args.ticketId : name === 'sa_spawn_subtask' ? args.parentTicketId : args.id) ?? '').trim()
        const id = rawId && /^T-\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId
        if (session.workspaceBound && session.defaultWorkspace && (!id || !this.domain.canReadReference(id, session.defaultWorkspace, channel))) {
          throw new Error('目标不属于当前工作区')
        }
        if (id) this.checkForeground(id, holder, args.foregroundRevision)
        else if (channel && name === 'sa_subscribe') throw new Error('前台退订必须指定工单')
      }
    }

    if (name === decisionMemoryTool.name) {
      if (session.multiplexed) {
        const ws = session.defaultWorkspace
        const activeInWs = ws
          ? this.domain.store.listRouterSessions().filter(s => s.status === 'active' && s.workspaceDir === ws)
          : []
        if (activeInWs.length === 1) {
          const only = activeInWs[0]!
          return callDecisionMemory(
            this.domain,
            { workspace: ws, channel: { surface: only.surface, clientSessionId: only.clientSessionId } },
            args,
          )
        }
        throw new Error('长期决定需要独立绑定的前台会话')
      }
      return callDecisionMemory(this.domain, { workspace: session.defaultWorkspace, channel: session.channel }, args)
    }

    if (name === 'sa_policy') {
      const action = typeof args.action === 'string' ? args.action : 'get'
      if (action === 'set') {
        if (session.residentRouter) {
          throw new Error('常驻 Router 禁止修改 Auto-Route Policy，请使用 super-agent on/off 切换')
        }
        const patch = {
          ...(args.defaultMode !== undefined ? { defaultMode: parseAutoRouteDecisionMode(args.defaultMode) } : {}),
          ...(args.surface !== undefined ? { surface: parsePoolKey(args.surface, 'surface') } : {}),
          ...(args.mode !== undefined ? { mode: parseAutoRouteMode(args.mode) } : {}),
          ...(typeof args.resetSurfaces === 'boolean' ? { resetSurfaces: args.resetSurfaces } : {}),
        }
        const { policy: next, backup } = this.applyAutoRoutePolicyPatch(patch)
        return {
          content: [{ type: 'text', text: JSON.stringify({ policy: next, backup }) }],
          structuredContent: { policy: next, backup },
        }
      }
      const policy = this.domain.getAutoRoutePolicy()
      return {
        content: [{ type: 'text', text: JSON.stringify({ policy }) }],
        structuredContent: { policy },
      }
    }

    if (name === 'sa_wait') {
      const channel = this.resolveSessionChannel(session, args)
      const ticketIds = Array.isArray(args.ticketIds)
        ? args.ticketIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
        : null
      const rawTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
        ? Math.trunc(args.timeoutMs)
        : DEFAULT_WAIT_TIMEOUT_MS
      const timeoutMs = Math.max(100, Math.min(MAX_WAIT_TIMEOUT_MS, rawTimeout))
      const surface = args.surface !== undefined ? parsePoolKey(args.surface, 'surface') : channel?.surface
      const clientSessionId = typeof args.clientSessionId === 'string' && args.clientSessionId.trim()
        ? args.clientSessionId.trim()
        : channel?.clientSessionId

      const workspace = session.workspaceBound ? session.defaultWorkspace : undefined
      const initial = this.evaluateWaitTargets({ ticketIds, surface, clientSessionId, workspace })
      if (initial.wake) {
        const payload = {
          wokenBy: initial.wokenBy,
          settled: initial.settled,
          remainingActiveIds: initial.remainingActiveIds,
          attentions: initial.attentions,
          tickets: initial.tickets.map(compactTicketForRouter),
          outbox: compactOutboxForRouter(initial.outbox, 6),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      }

      if (this.stopped) {
        const payload = {
          wokenBy: 'daemon_stopping' as const,
          settled: false,
          remainingActiveIds: initial.remainingActiveIds,
          attentions: initial.attentions,
          tickets: initial.tickets.map(compactTicketForRouter),
          outbox: compactOutboxForRouter(initial.outbox, 6),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      }

      return await new Promise<Record<string, unknown>>(resolve => {
        const reg: WaitRegistration = {
          workspace,
          ticketIds,
          surface,
          clientSessionId,
          resolve,
          settled: false,
          timer: setTimeout(() => {
            this.resolveWaiter(reg, 'timeout')
          }, timeoutMs),
        }
        this.waitQueue.add(reg)
        const onClose = () => {
          this.resolveWaiter(reg, 'cancelled')
        }
        req?.once('close', onClose)
      })
    }

    if (name === 'sa_submit') {
      if (args.workspace !== undefined && args.workspace !== null && typeof args.workspace !== 'string') {
        throw new Error('workspace 必须为字符串')
      }
      if (args.repoCommonDir !== undefined && args.repoCommonDir !== null && typeof args.repoCommonDir !== 'string') {
        throw new Error('repoCommonDir 必须为字符串')
      }
      const candidateChannel = this.peekSubmitChannel(session, args)
      const explicitRaw = typeof args.workspace === 'string' ? args.workspace.trim() : undefined
      let resolvedWorkspace: string | null | undefined = explicitRaw === undefined || explicitRaw === '.' || explicitRaw === './'
        ? undefined
        : explicitRaw
      if (explicitRaw === undefined || explicitRaw === '.' || explicitRaw === './') {
        const routerRow = this.domain.store.getRouterSession(candidateChannel.surface, candidateChannel.clientSessionId)
        if (routerRow?.workspaceDir && !isNoWorkspace(routerRow.workspaceDir)) {
          resolvedWorkspace = routerRow.workspaceDir
        } else if (session.defaultWorkspace && !isNoWorkspace(session.defaultWorkspace)) {
          resolvedWorkspace = session.defaultWorkspace
        }
      }
      if (session.workspaceBound && session.defaultWorkspace) {
        const normalizedTarget = this.domain.normalizeWorkspaceScope(resolvedWorkspace ?? 'sa:no-workspace')
        if (normalizedTarget !== session.defaultWorkspace) {
          throw new Error('目标工作区与当前会话绑定目录不一致')
        }
      }
      const tasks = parseTaskInputs(args.tasks)
      const threads = Array.isArray(args.threads)
        ? args.threads.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : undefined
      const eventRefArg = typeof args.eventRef === 'string' && args.eventRef.trim() ? args.eventRef.trim() : undefined
      const submitted = this.domain.submit({
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        workspace: resolvedWorkspace,
        ...(args.repoCommonDir !== undefined && args.repoCommonDir !== null
          ? { repoCommonDir: args.repoCommonDir as string }
          : {}),
        ...(eventRefArg ? { eventRef: eventRefArg } : {}),
        ...(threads && threads.length ? { threads } : {}),
        message: String(args.message ?? ''),
        tasks,
        channel: candidateChannel,
      })
      if (!session.multiplexed) {
        session.channel ??= candidateChannel
        session.defaultWorkspace ??= submitted[0]!.workspace
        this.outboxRelay.flushPendingForSession(session)
      }
      const dispatch = await this.scheduleDispatch()
      const tickets = submitted.map(t => this.domain.get(t.id) ?? t)
      this.notifyChange('ticket.submitted', { tickets, dispatch })
      const compactTickets = tickets.map(compactTicketForRouter)
      const effectiveWorkspace = compactTickets[0]?.workspace ?? resolvedWorkspace ?? 'sa:no-workspace'
      const goalSummary = compactTickets.map(t => `「${t.title}」`).join('、')
      const notice = compactTickets.length > 1
        ? `已在后台安排 ${compactTickets.length} 项工作：${goalSummary}，你可以继续交流。`
        : `已在后台安排工作：${goalSummary}，你可以继续交流。`
      return {
        content: [{ type: 'text', text: JSON.stringify({ workspace: effectiveWorkspace, notice, tickets: compactTickets, dispatch }) }],
        structuredContent: { workspace: effectiveWorkspace, notice, tickets: compactTickets, dispatch },
      }
    }

    if (name === 'sa_follow') {
      const channel = this.resolveSessionChannel(session, args)
      const mode = args.mode !== undefined ? parseAccessMode(args.mode) : undefined
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const id = String(args.id ?? '')
      const text = String(args.text ?? '')
      if (args.reauthorize === true) {
        if (mode === undefined) throw new Error('reauthorize 需要明确指定目标 mode')
        const escalated = this.domain.escalateFollow({ opId, id, text, mode, channel })
        const dispatch = await this.scheduleDispatch()
        const ticket = this.domain.get(escalated.ticket.id) ?? escalated.ticket
        this.notifyChange('ticket.submitted', { tickets: [ticket], escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch })
        const compactTicket = compactTicketForRouter(ticket)
        return {
          content: [{ type: 'text', text: JSON.stringify({ ticket: compactTicket, escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch }) }],
          structuredContent: { ticket: compactTicket, escalatedFromTicketId: escalated.escalatedFromTicketId, dispatch },
        }
      }
      const followed = this.domain.follow({
        opId,
        id,
        text,
        ...(mode !== undefined ? { mode } : {}),
      })
      const dispatch = await this.scheduleDispatch()
      const ticket = this.domain.get(followed.id) ?? followed
      this.notifyChange('ticket.followed', { ticket, dispatch })
      const compactTicket = compactTicketForRouter(ticket)
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket: compactTicket, dispatch }) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }

    if (name === 'sa_subscribe') {
      this.resolveSessionChannel(session, args)
      const action = String(args.action ?? 'subscribe').trim()
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const thread = String(args.thread ?? '')
      if (action === 'unsubscribe') {
        const result = this.domain.unsubscribeThread({
          opId,
          thread,
          ...(typeof args.ticketId === 'string' && args.ticketId.trim() ? { ticketId: args.ticketId.trim() } : {}),
          ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
        })
        this.notifyChange('ticket.followed', result)
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        }
      }
      if (action !== 'subscribe') {
        throw new Error(`无效的 sa_subscribe action: ${action}`)
      }
      const ticketId = String(args.ticketId ?? '').trim()
      if (!ticketId) throw new Error('subscribe 操作必须传入 ticketId')
      const result = this.domain.subscribeThread({
        opId,
        ticketId,
        thread,
        contextOnly: args.contextOnly === true,
        trackLifecycle: args.trackLifecycle !== false,
      })
      this.notifyChange('ticket.followed', result)
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      }
    }

    if (name === 'sa_status') {
      this.refreshTranscriptUsagesThrottled()
      const channel = this.resolveSessionChannel(session, args)
      const scoped = session.workspaceBound && session.defaultWorkspace
        ? {...args, workspace:session.defaultWorkspace, all:false} : args
      const structured = this.buildPanelStructuredContent(scoped, channel)
      const requestedId = typeof args.id === 'string' && /^T-\d+$/i.test(args.id.trim())
        ? args.id.trim().toUpperCase() : undefined
      const subtaskTree = requestedId && structured.tickets.some(t => t.id === requestedId)
        ? (() => {
            const tree = this.domain.getSubtaskTree(requestedId)
            return tree.children.length > 0 || tree.parent.parentTicketId
              ? {
                  parentId: tree.parent.parentTicketId ?? null,
                  childIds: tree.children.map(c => c.id),
                  activeCount: tree.activeCount,
                  failed: tree.failed,
                  reports: tree.reports,
                  tokenUsage: tree.tokenUsage,
                }
              : undefined
          })()
        : undefined
      if (session.residentRouter) {
        const slimTicket = (t: ReturnType<typeof compactTicketForRouter>) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          mode: t.mode,
          poolKey: t.poolKey,
          generation: t.generation,
          workspace: t.workspace,
          holdsSlot: t.holdsSlot,
          waitReason: t.waitReason ?? null,
          requestedModel: t.requestedModel ?? null,
          confirmedModel: t.confirmedModel ?? null,
          updatedAt: t.updatedAt,
          ...(typeof t.summary === 'string' && t.summary ? { summary: truncateText(t.summary, 200) } : {}),
        })
        const activeTickets = structured.tickets
          .filter(t => !['completed', 'failed', 'cancelled'].includes(t.status))
          .map(compactTicketForRouter)
        const recentTerminal = structured.tickets
          .filter(t => ['completed', 'failed', 'cancelled'].includes(t.status))
          .slice(-5)
          .map(compactTicketForRouter)
        const routerPayload = {
          policy: structured.policy,
          pools: structured.pools.map(p => ({
            poolKey: p.poolKey,
            maxWorkers: p.maxWorkers,
            activeSlots: p.activeSlots,
            queuedCount: p.queuedCount,
            rateLimited: p.rateLimited,
          })),
          activeCount: activeTickets.length,
          terminalShown: recentTerminal.length,
          tickets: [...activeTickets.map(slimTicket), ...recentTerminal.map(slimTicket)],
          attentions: structured.attentions,
          outbox: compactOutboxForRouter(structured.outbox, 5),
          ...(subtaskTree ? { subtaskTree } : {}),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(routerPayload) }],
          structuredContent: routerPayload,
        }
      }
      const compactTextPayload = {
        ...structured,
        ...(subtaskTree ? { subtaskTree } : {}),
        tickets: structured.tickets.map(compactTicketForRouter),
        outbox: compactOutboxForRouter(structured.outbox, RECENT_OUTBOX_LIMIT),
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(compactTextPayload) }],
        structuredContent: subtaskTree ? { ...structured, subtaskTree } : structured,
      }
    }

    if (name === 'sa_read') {
      const refStr = String(args.ref ?? '').trim()
      const serializeOutboxItem = (rec: OutboxRecord, audit?: unknown) => {
        const ticketId = rec.ticketId ? (this.domain.store.getTicketIndex(rec.ticketId)?.id ?? rec.ticketId) : null
        const pendingAtt = ticketId ? this.domain.store.getPendingAttentionForTicket(ticketId) : undefined
        return {
          id: rec.id,
          kind: rec.kind,
          ticketId,
          workspace: rec.channel.address.workspace ?? null,
          text: rec.text,
          status: rec.status,
          createdAt: rec.createdAt,
          ...(audit !== undefined ? { updatedAt: rec.updatedAt, audit } : {}),
          pendingAttention: pendingAtt
            ? {
                id: pendingAtt.id,
                kind: pendingAtt.kind,
                prompt: pendingAtt.prompt,
                options: pendingAtt.options,
                status: pendingAtt.status,
              }
            : null,
        }
      }
      if (refStr === 'outbox:pending') {
        if (session.residentRouter && !session.channel) {
          throw new Error('external_source 信封禁止读取用户窗口 Outbox 回执')
        }
        const wsScope = session.defaultWorkspace ?? NO_WORKSPACE_SCOPE
        let pending: OutboxRecord[]
        if (session.channel) {
          pending = this.domain.store.pendingOutbox({
            source: 'local:' + session.channel.surface,
            thread: session.channel.clientSessionId,
            workspace: wsScope,
          }).filter(rec => {
            if (!rec.ticketId) return true
            const row = this.domain.store.getTicketIndex(rec.ticketId)
            if (!row) return false
            return row.surface === session.channel!.surface
              && row.clientSessionId === session.channel!.clientSessionId
              && row.workspaceDir === wsScope
          })
        } else if (session.pendingClientSessionId || (session.workspaceBound && session.defaultWorkspace && isNoWorkspace(session.defaultWorkspace))) {
          pending = []
        } else {
          const allPending = this.domain.store.listOutbox('pending')
          pending = session.workspaceBound && session.defaultWorkspace
            ? allPending.filter(rec => {
                const ws = rec.channel.address.workspace
                return Boolean(ws && this.domain.normalizeWorkspaceScope(ws) === session.defaultWorkspace)
              })
            : allPending
        }
        const items = pending.map(item => serializeOutboxItem(item))
        const payload = { ref: refStr, items, nextOffset: null }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      if (refStr.startsWith('outbox:')) {
        if (session.residentRouter && !session.channel) {
          throw new Error('external_source 信封禁止读取用户窗口 Outbox 回执')
        }
        const outboxId = refStr.slice('outbox:'.length).trim()
        const rec = this.domain.store.getOutboxById(outboxId)
        if (!rec) throw new Error(`找不到引用 ${refStr}`)
        if (session.workspaceBound && session.defaultWorkspace && rec.channel.address.workspace
            && this.domain.normalizeWorkspaceScope(rec.channel.address.workspace) !== session.defaultWorkspace) {
          throw new Error('找不到当前工作区内的引用')
        }
        if (session.channel && (
          rec.channel.source !== 'local:' + session.channel.surface
          || rec.channel.thread !== session.channel.clientSessionId
        )) {
          throw new Error('无权读取非当前持有窗口的 Outbox 消息')
        }
        const audit = this.domain.store.getDoc('delivery_audit', rec.id) ?? null
        const payload = {
          ref: refStr,
          items: [serializeOutboxItem(rec, audit)],
          nextOffset: null,
        }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      if (session.workspaceBound && session.defaultWorkspace &&
          !this.domain.canReadReference(refStr, session.defaultWorkspace, session.channel)) {
        throw new Error('找不到当前工作区内的引用')
      }
      const page = this.domain.read(refStr, {
        offset: typeof args.offset === 'number' ? args.offset : 0,
        limit: typeof args.limit === 'number' ? args.limit : 20,
      })
      if (!page) throw new Error(`找不到引用 ${refStr}`)
      return {
        content: [{ type: 'text', text: JSON.stringify(page) }],
        structuredContent: page,
      }
    }

    if (name === 'sa_takeover') {
      const ch = this.resolveSessionChannel(session, args)
      if (!ch) throw new Error('接管需要指定 surface 与 clientSessionId')
      const opId = typeof args.opId === 'string' && args.opId.trim() ? args.opId.trim() : randomUUID()
      const scope = this.parseTakeoverScope(args.scope)
      const ticketIds = this.parseTakeoverTicketIds(args.ticketIds, args.id)
      if (args.allowAllWorkspaces !== undefined && typeof args.allowAllWorkspaces !== 'boolean') {
        throw new Error('allowAllWorkspaces 必须为布尔值')
      }
      if (args.workspace !== undefined && args.workspace !== null && (typeof args.workspace !== 'string' || !args.workspace.trim())) {
        throw new Error('工作目录 不能为空')
      }
      const explicitWorkspace = typeof args.workspace === 'string' && args.workspace.trim()
        ? args.workspace.trim()
        : undefined
      let workspace: string | undefined
      if (session.workspaceBound && session.defaultWorkspace) {
        if (args.allowAllWorkspaces === true) {
          throw new Error('当前工作区绑定会话禁止跨全工作区接管')
        }
        if (explicitWorkspace && this.domain.normalizeWorkspaceScope(explicitWorkspace) !== session.defaultWorkspace) {
          throw new Error('目标工作区与当前会话绑定目录不一致')
        }
        workspace = session.defaultWorkspace
      } else {
        workspace = explicitWorkspace ?? (args.allowAllWorkspaces === true || scope === 'ticket' ? undefined : session.defaultWorkspace)
      }
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      const newModel = parseOptionalModel(args.newModel)
      const newReasoningEffort = parseOptionalEffort(args.newReasoningEffort)
      const batch = await this.domain.takeOverExecution({
        opId,
        targetSurface: ch.surface,
        targetSessionId: ch.clientSessionId,
        ...(workspace ? { workspace } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(ticketIds !== undefined ? { ticketIds } : {}),
        ...(args.sourcePool !== undefined ? { sourcePool: parseExecutionPoolKey(args.sourcePool, 'sourcePool') } : {}),
        ...(args.allowAllWorkspaces === true ? { allowAllWorkspaces: true } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(newModel !== undefined ? { newModel } : {}),
        ...(newReasoningEffort !== undefined ? { newReasoningEffort } : {}),
        ...(typeof args.lockNewModel === 'boolean' ? { lockNewModel: args.lockNewModel } : {}),
      }, this.adapters)
      this.outboxRelay.releaseTransferred(batch.items.flatMap(item => item.movedOutboxIds ?? []))
      this.drainOutbox()
      this.notifyPendingAttentions(batch.items.map(item => item.ticketId))
      void this.scheduleDispatch()
      this.notifyChange('ticket.controlled', { takeover: batch })
      return {
        content: [{ type: 'text', text: JSON.stringify(batch) }],
        structuredContent: batch,
      }
    }

    if (name === 'sa_spawn_subtask') {
      const childModel = parseOptionalModel(args.model, 'model')
      const childEffort = parseOptionalEffort(args.reasoningEffort)
      let reviewTargetTicketId: string | undefined
      if (args.reviewTargetTicketId !== undefined && args.reviewTargetTicketId !== null) {
        if (typeof args.reviewTargetTicketId !== 'string' || !/^T-\d+$/i.test(args.reviewTargetTicketId.trim())) {
          throw new Error('reviewTargetTicketId 必须为合法工单编号')
        }
        reviewTargetTicketId = args.reviewTargetTicketId.trim().toUpperCase()
      }
      assertNoRemovedReviewModeFields(args)
      if (args.reviewRequired !== undefined && typeof args.reviewRequired !== 'boolean') {
        throw new Error('reviewRequired 必须为布尔值')
      }
      if (args.isolateWorktree !== undefined && typeof args.isolateWorktree !== 'boolean') {
        throw new Error('isolateWorktree 必须为布尔值')
      }
      const child = this.domain.spawnChildTicket({
        opId: typeof args.opId === 'string' && args.opId.trim() ? args.opId.trim() : randomUUID(),
        parentTicketId: String(args.parentTicketId ?? '').trim().toUpperCase(),
        title: String(args.title ?? ''),
        instructions: String(args.instructions ?? ''),
        ...(args.mode !== undefined ? { mode: parseAccessMode(args.mode) } : {}),
        ...(args.role !== undefined ? { role: parseAgentRole(args.role) } : {}),
        ...(typeof args.workspace === 'string' && args.workspace.trim() ? { workspace: args.workspace.trim() } : {}),
        ...(args.gitDeliveryMode !== undefined ? { gitDeliveryMode: parseGitDeliveryMode(args.gitDeliveryMode) } : {}),
        ...(args.isolateWorktree !== undefined ? { isolateWorktree: args.isolateWorktree } : {}),
        ...(typeof args.priority === 'number' ? { priority: args.priority } : {}),
        ...(typeof args.budgetTokens === 'number' ? { budgetTokens: args.budgetTokens } : {}),
        ...(args.complexity === 'simple' || args.complexity === 'standard' || args.complexity === 'complex'
          ? { complexity: args.complexity } : {}),
        ...(childModel !== undefined ? { model: childModel } : {}),
        ...(childEffort !== undefined ? { reasoningEffort: childEffort } : {}),
        ...(typeof args.modelLocked === 'boolean' ? { modelLocked: args.modelLocked } : {}),
        ...(args.reviewRequired !== undefined ? { reviewRequired: args.reviewRequired } : {}),
        ...(reviewTargetTicketId !== undefined ? { reviewTargetTicketId } : {}),
        ...(args.targetPool !== undefined ? { targetPool: parseExecutionPoolKey(args.targetPool, 'targetPool') } : {}),
      })
      void this.scheduleDispatch()
      this.notifyChange('ticket.submitted', { tickets: [child] })
      const payload = compactTicketForRouter(child)
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    }

    if (name === 'sa_control') {
      if (args.assignmentId !== undefined || args.ackDirtyLease !== undefined || args.generation !== undefined) {
        throw new Error('人工核销参数（assignmentId / ackDirtyLease / generation）仅允许通过独立管理员通道使用')
      }
      if (args.confirmNoActiveExecution !== undefined && typeof args.confirmNoActiveExecution !== 'boolean') {
        throw new Error('confirmNoActiveExecution 必须为布尔值')
      }
      if (args.reason !== undefined && typeof args.reason !== 'string') {
        throw new Error('reason 必须为字符串')
      }
      const confirmNoActiveExecution = args.confirmNoActiveExecution === true
      const rawReason = typeof args.reason === 'string' ? args.reason : undefined
      const reason = rawReason !== undefined ? rawReason.trim() : undefined
      if (rawReason !== undefined && !reason) {
        throw new Error('reason 不能为空字符串')
      }
      if (reason !== undefined && !confirmNoActiveExecution) {
        throw new Error('reason 仅可配合 confirmNoActiveExecution: true 使用')
      }
      const actorChannel = confirmNoActiveExecution
        ? this.resolveExplicitCallerIdentity(session, args, '人工核销').channel
        : this.resolveSessionChannel(session, args)
      const actionRaw = String(args.action ?? '')
      if (actionRaw !== 'pause' && actionRaw !== 'cancel' && actionRaw !== 'resume') {
        throw new Error(`无效的控制动作: ${actionRaw}`)
      }
      const action: ControlAction = actionRaw
      if (confirmNoActiveExecution && action === 'pause') {
        throw new Error('pause 不支持 confirmNoActiveExecution，人工核销仅适用于 cancel（以及无句柄 needs_reconcile 的 resume）')
      }
      const opId = typeof args.opId === 'string' && args.opId ? args.opId : randomUUID()
      const rawTicketId = String(args.id ?? '').trim()
      const ticketId = /^T-\d+$/i.test(rawTicketId) ? rawTicketId.toUpperCase() : rawTicketId
      const existing = this.domain.get(ticketId)
      const expectedReconcileScope = existing && (action === 'cancel' || action === 'resume')
        ? `reconcile:${existing.id}:${action === 'resume' ? 'retry' : 'cancel'}`
        : null
      const priorReconcileOp = expectedReconcileScope
        ? this.domain.store.getDoc<{ scope: string }>('op', opId)
        : undefined
      const isReconcileReplay = Boolean(priorReconcileOp && expectedReconcileScope && priorReconcileOp.scope === expectedReconcileScope)
      if (confirmNoActiveExecution) {
        if (!existing) throw new Error('工单不存在')
        if (existing.status !== 'needs_reconcile' && !isReconcileReplay) {
          throw new Error(`工单 ${existing.id} 当前状态为 ${existing.status}，仅 needs_reconcile 状态允许使用 confirmNoActiveExecution`)
        }
      }
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      let controlled: TicketView
      if (existing?.status === 'needs_reconcile' || isReconcileReplay) {
        if (action === 'pause') {
          controlled = this.domain.control({ opId, id: ticketId, action: 'pause' })
        } else if (action === 'resume') {
          controlled = await this.domain.reconcile({
            opId,
            id: ticketId,
            action: 'retry',
            adapters: this.adapters,
            confirmNoActiveExecution,
            adminAuthorized: false,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(confirmNoActiveExecution && actorChannel ? { expectedChannel: actorChannel } : {}),
            ...(confirmNoActiveExecution && session.workspaceBound && session.defaultWorkspace ? { expectedWorkspace: session.defaultWorkspace } : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(actorChannel ? { actor: actorChannel } : {}),
          })
        } else if (confirmNoActiveExecution) {
          controlled = await this.domain.reconcile({
            opId,
            id: ticketId,
            action: 'cancel',
            adapters: this.adapters,
            confirmNoActiveExecution: true,
            adminAuthorized: false,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(actorChannel ? { expectedChannel: actorChannel } : {}),
            ...(session.workspaceBound && session.defaultWorkspace ? { expectedWorkspace: session.defaultWorkspace } : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(actorChannel ? { actor: actorChannel } : {}),
          })
        } else {
          const preRow = this.domain.store.getTicketIndex(ticketId)
          const preRevision = preRow ? this.domain.store.foregroundRevision(preRow.id) : 0
          const boundHolder = this.resolveBoundForegroundHolder(session, actorChannel)
          try {
            controlled = await this.domain.reconcile({
              opId,
              id: ticketId,
              action: 'cancel',
              adapters: this.adapters,
              confirmNoActiveExecution: false,
              adminAuthorized: false,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              ...(boundHolder ? { expectedChannel: boundHolder } : {}),
              ...(session.workspaceBound && session.defaultWorkspace ? { expectedWorkspace: session.defaultWorkspace } : {}),
              ...(actorChannel ? { actor: actorChannel } : {}),
            })
          } catch (error) {
            if (
              preRow
              && error instanceof ReconcileError
              && (
                error.code === 'active_execution'
                || ((error.code === 'quiescence_unconfirmed' || error.code === 'quiescence_conflict') && preRow.stopTarget !== 'cancelled')
              )
            ) {
              this.domain.control({
                opId: `${opId}:cancel-intent`,
                id: ticketId,
                action: 'cancel',
                expectedState: {
                  surface: preRow.surface,
                  clientSessionId: preRow.clientSessionId,
                  workspaceDir: preRow.workspaceDir,
                  foregroundRevision: preRevision,
                  activeAssignmentId: preRow.activeAssignmentId,
                  activeGeneration: preRow.activeGeneration,
                  status: 'needs_reconcile',
                },
              })
              await this.scheduleControls()
              controlled = this.domain.get(ticketId)!
            } else {
              throw error
            }
          }
        }
      } else {
        controlled = this.domain.control({ opId, id: ticketId, action })
      }
      const dispatch = action === 'resume' ? await this.scheduleDispatch() : await this.scheduleControls()
      this.syncLegacyAgyAppDrainAdapter()
      const ticket = this.domain.get(controlled.id) ?? controlled
      this.notifyChange('ticket.controlled', { ticket, dispatch })
      const compactTicket = compactTicketForRouter(ticket)
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket: compactTicket, dispatch }) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }

    if (name === 'sa_diagnose') {
      const channel = this.resolveSessionChannel(session, args)
      const id = String(args.id ?? '').trim().toUpperCase()
      if (!/^T-\d+$/.test(id)) throw new Error('sa_diagnose 需要有效的工单编号')
      if (session.workspaceBound && session.defaultWorkspace && !this.domain.canReadReference(id, session.defaultWorkspace, channel)) {
        throw new Error('目标不属于当前工作区')
      }
      const explanation = await new IndependentWatchdog(this.paths).explainTicket(id)
      return {
        content: [{ type: 'text', text: JSON.stringify(explanation) }],
        structuredContent: explanation,
      }
    }

    if (name === 'sa_resolve_attention') {
      const attentionId = String(args.attentionId ?? '')
      const resolveAtt = this.domain.store.getAttention(attentionId)
      const isAmbiguous = resolveAtt?.assignmentId.startsWith('ambiguous-event:') ?? false
      const ambigCaller = isAmbiguous ? this.resolveAmbiguousCallerIdentity(session, args) : undefined
      const ch = isAmbiguous ? ambigCaller!.channel : this.resolveSessionChannel(session, args)
      const holder = isAmbiguous ? ambigCaller!.channel : this.resolveBoundForegroundHolder(session, ch)
      const respond = this.nativeRequests.get(attentionId)
      if (!respond && this.domain.store.getDoc('native_request',attentionId)
          && this.domain.store.getAttention(attentionId)?.status === 'pending') {
        this.domain.expireAttention(attentionId)
        throw new Error('原生审批请求已失效')
      }
      if (args.defer !== undefined && typeof args.defer !== 'boolean') {
        throw new Error('defer 必须为布尔值')
      }
      const decision = args.decision !== undefined
        ? parseTakeoverReviewConflictDecision(args.decision)
        : undefined
      const expectedRevision = parseOptionalNonNegativeInt(args.foregroundRevision)
      const targetTicketId = typeof args.targetTicketId === 'string' && args.targetTicketId.trim()
        ? args.targetTicketId.trim().toUpperCase()
        : undefined
      const resolved = this.domain.resolveAttention({
        native: !!respond,
        opId: typeof args.opId === 'string' && args.opId ? args.opId : randomUUID(),
        attentionId,
        ...(typeof args.allow === 'boolean' ? { allow: args.allow } : {}),
        ...(typeof args.defer === 'boolean' ? { defer: args.defer } : {}),
        ...(args.scope === 'once' ? { scope: 'once' as const } : {}),
        ...(typeof args.reply === 'string' ? { reply: args.reply } : {}),
        ...(decision !== undefined ? { decision } : {}),
        ...(targetTicketId !== undefined ? { targetTicketId } : {}),
        ...(holder ? { callerChannel: holder } : {}),
        ...(ambigCaller?.workspace !== undefined
          ? { callerWorkspace: ambigCaller.workspace }
          : (session.workspaceBound && session.defaultWorkspace ? { callerWorkspace: session.defaultWorkspace } : {})),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      })
      respond?.({allow:args.allow === true, ...(typeof args.reply === 'string' ? {reply:args.reply} : {})})
      const dispatch = await this.scheduleDispatch()
      const ticket = this.domain.get(resolved.id) ?? resolved
      this.notifyChange('attention.resolved', { ticket, dispatch })
      const compactTicket = compactTicketForRouter(ticket)
      return {
        content: [{ type: 'text', text: JSON.stringify({ ticket: compactTicket, dispatch }) }],
        structuredContent: { ticket: compactTicket, dispatch },
      }
    }

    if (name === 'sa_open_panel') {
      this.refreshTranscriptUsagesThrottled()
      const channel = this.resolveSessionChannel(session, args)
      const scoped = session.workspaceBound && session.defaultWorkspace
        ? {...args, workspace:session.defaultWorkspace, all:false} : args
      const structured = this.buildPanelStructuredContent(scoped, channel)
      const focusAttentionId = typeof args.focusAttentionId === 'string' && args.focusAttentionId.trim()
        ? args.focusAttentionId.trim()
        : undefined
      const out = focusAttentionId ? { ...structured, focusAttentionId } : structured
      return {
        content: [{ type: 'text', text: `Super Agent 当前工单数: ${structured.tickets.length}` }],
        structuredContent: out,
      }
    }

    throw new Error(`未知 Router 工具: ${name}`)
  }

  private async handleWorkerEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Worker 回调端点仅接受 POST' })
      return
    }
    const tokenRecord = this.resolveActiveWorkerToken(readBearerToken(req))
    if (!tokenRecord) {
      sendJson(res, 401, { error: 'Worker Token 无效、已过期或对应工单代次已终止' })
      return
    }

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, rpcErr(null, -32700, error instanceof Error ? error.message : String(error)))
      return
    }

    const reqObj = asObj(body)
    const method = typeof reqObj.method === 'string' ? reqObj.method : ''
    const id = typeof reqObj.id === 'string' || typeof reqObj.id === 'number' || reqObj.id === null ? reqObj.id : undefined
    const params = asObj(reqObj.params)

    if (method === 'initialize') {
      sendJson(res, 200, rpcOk(id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'super-agent-worker', version: '0.1.0' },
      }))
      return
    }
    if (method === 'notifications/initialized') {
      res.writeHead(202).end()
      return
    }
    if (method === 'tools/list') {
      sendJson(res, 200, rpcOk(id, { tools: WORKER_TOOLS }))
      return
    }
    if (method !== 'tools/call') {
      sendJson(res, 200, rpcErr(id, -32601, `Worker 端点禁止调用该方法: ${method}`))
      return
    }

    const toolName = typeof params.name === 'string' ? params.name : ''
    const args = asObj(params.arguments)

    if (
      (typeof args.ticketId === 'string' && args.ticketId !== tokenRecord.ticketId)
      || (typeof args.assignmentId === 'string' && args.assignmentId !== tokenRecord.assignmentId)
      || (typeof args.generation === 'number' && args.generation !== tokenRecord.generation)
    ) {
      sendJson(res, 200, rpcErr(id, -32003, 'Worker Token 仅允许回报自身绑定的 (ticketId, assignmentId, generation)'))
      return
    }

    try {
      if (toolName === 'sa_worker_progress') {
        const parsedUsage = parseTokenUsage(args.tokenUsage, 'worker-report')
        if (parsedUsage) {
          const updatedUsage = this.domain.recordTokenUsage(tokenRecord.assignmentId, tokenRecord.generation, parsedUsage)
          if (updatedUsage) this.notifyChange('worker.usage', updatedUsage)
        }
        const view = this.domain.progress(tokenRecord.ticketId, {
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          ...(typeof args.checkpoint === 'string' ? { checkpoint: args.checkpoint } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        })
        this.notifyChange('worker.progress', view)
        const compactView = compactTicketForRouter(view)
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(compactView) }], structuredContent: compactView }))
        return
      }

      if (toolName === 'sa_worker_attention') {
        const kind = args.kind === 'approval' ? 'approval' : 'question'
        const options = Array.isArray(args.options)
          ? args.options.filter((opt): opt is string => typeof opt === 'string')
          : undefined
        const pending = this.domain.store.getPendingAttentionForTicket(tokenRecord.ticketId)
        if (pending && this.nativeRequests.has(pending.id)) throw new Error('原生审批尚未结束')
        const record = this.domain.raiseAttention({
          id: tokenRecord.ticketId,
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          kind,
          prompt: String(args.prompt ?? ''),
          ...(options !== undefined ? { options } : {}),
          ...(typeof args.dirtyWorktree === 'boolean' ? { dirtyWorktree: args.dirtyWorktree } : {}),
        })
        this.drainOutbox()
        const attentionTicket = this.domain.get(record.ticketId)
        this.notifyChange('worker.attention', { ...record, ticket: attentionTicket })
        this.notifyAttentionDesktop(record, attentionTicket)
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record }))
        return
      }

      if (toolName === 'sa_worker_report') {
        if (typeof args.accepted !== 'boolean') throw new Error('sa_worker_report 需要 accepted 布尔值，请补充后重试')
        const parsedUsage = parseTokenUsage(args.tokenUsage, 'worker-report')
        if (parsedUsage) {
          const updatedUsage = this.domain.recordTokenUsage(tokenRecord.assignmentId, tokenRecord.generation, parsedUsage)
          if (updatedUsage) this.notifyChange('worker.usage', updatedUsage)
        }
        const ticket = this.domain.get(tokenRecord.ticketId)
        if ((ticket?.requirementsVersion !== 1 || args.requirementsVersion !== undefined)
            && !Number.isSafeInteger(args.requirementsVersion)) {
          throw new Error('请明确回报已处理的 requirementsVersion，不得推定最新版')
        }
        let reviewVerdict: ReviewReportPayload | undefined
        if (args.reviewVerdict !== undefined) {
          if (typeof args.reviewVerdict !== 'object' || args.reviewVerdict === null || Array.isArray(args.reviewVerdict)) {
            throw new Error('reviewVerdict 必须为对象')
          }
          const rv = args.reviewVerdict as Record<string, unknown>
          const verdict = parseReviewVerdict(rv.verdict)
          const rawTargetId = typeof rv.targetTicketId === 'string' ? rv.targetTicketId.trim().toUpperCase() : ''
          if (!/^T-\d+$/.test(rawTargetId)) {
            throw new Error('reviewVerdict.targetTicketId 必须为合法工单编号')
          }
          if (rv.targetRequirementsVersion !== undefined
              && (typeof rv.targetRequirementsVersion !== 'number' || !Number.isSafeInteger(rv.targetRequirementsVersion) || rv.targetRequirementsVersion < 1)) {
            throw new Error('reviewVerdict.targetRequirementsVersion 必须为正整数')
          }
          if (rv.targetArtifactDigest !== undefined && rv.targetArtifactDigest !== null
              && (typeof rv.targetArtifactDigest !== 'string' || !rv.targetArtifactDigest.trim())) {
            throw new Error('reviewVerdict.targetArtifactDigest 必须为非空字符串')
          }
          if (rv.summary !== undefined && typeof rv.summary !== 'string') {
            throw new Error('reviewVerdict.summary 必须为字符串')
          }
          let artifactDigestField: { targetArtifactDigest?: string | null } = {}
          if (typeof rv.targetArtifactDigest === 'string') {
            artifactDigestField = { targetArtifactDigest: rv.targetArtifactDigest.trim() }
          } else if (rv.targetArtifactDigest === null) {
            artifactDigestField = { targetArtifactDigest: null }
          }
          reviewVerdict = {
            verdict,
            targetTicketId: rawTargetId,
            ...(typeof rv.targetRequirementsVersion === 'number' ? { targetRequirementsVersion: rv.targetRequirementsVersion } : {}),
            ...artifactDigestField,
            ...(typeof rv.summary === 'string' ? { summary: rv.summary } : {}),
          }
        }
        const reportInput: ReportInput = {
          assignmentId: tokenRecord.assignmentId,
          generation: tokenRecord.generation,
          requirementsVersion: typeof args.requirementsVersion === 'number' ? args.requirementsVersion : 1,
          ...(typeof args.threadId === 'string' ? { threadId: args.threadId } : {}),
          ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
          summary: String(args.summary ?? ''),
          accepted: args.accepted === true,
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          ...(reviewVerdict ? { reviewVerdict } : {}),
        }
        const prepared = this.domain.prepareVerification(tokenRecord.ticketId, reportInput)
        let view = prepared.view
        if (prepared.proceed && prepared.handle) {
          const verifying = this.verifyResult(tokenRecord.ticketId, tokenRecord.assignmentId, tokenRecord.generation, 'verifying',
            () => this.domain.finishVerification(prepared, reportInput, this.adapters))
          if (prepared.handle.adapter === 'agy-app' || prepared.handle.adapter === 'codex-app-server') {
            const payload = {id:tokenRecord.ticketId,status:'verifying'}
            sendJson(res,200,rpcOk(id,{content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload}))
            return
          }
          view = await verifying ?? view
        }
        const compactView = compactTicketForRouter(view)
        sendJson(res, 200, rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(compactView) }], structuredContent: compactView }))
        return
      }

      sendJson(res, 200, rpcErr(id, -32601, `Worker 回调面不暴露工具: ${toolName}`))
    } catch (error) {
      sendJson(res, 200, rpcErr(id, -32000, error instanceof Error ? error.message : String(error)))
    }
  }

  private recordAgyAppEndpoint(surface: PoolKey, clientSessionId: string, raw: unknown): void {
    this.outboxRelay.recordAgyAppEndpoint(surface, clientSessionId, raw)
  }

  private async handleRouterPushClaim(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Push claim 端点仅接受 POST' })
      return
    }
    if (!this.verifyRouterAuth(req, res)) return
    if (this.stopped) {
      sendJson(res, 503, { error: 'Coordinator 正在停机' })
      return
    }
    let obj: Record<string, unknown>
    try {
      obj = asObj(await readJsonBody(req))
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const rawNonce = typeof obj.nonce === 'string' ? obj.nonce.trim().toLowerCase() : ''
    if (rawNonce && !/^[a-f0-9-]{8,64}$/.test(rawNonce)) {
      sendJson(res, 400, { error: '回执凭证格式无效' })
      return
    }
    let surface: PoolKey
    try {
      surface = parsePoolKey(obj.surface, 'surface')
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    const clientSessionId = typeof obj.clientSessionId === 'string' ? obj.clientSessionId.trim() : ''
    if (!clientSessionId) {
      sendJson(res, 400, { error: 'clientSessionId 不能为空' })
      return
    }
    const rawWorkspace = typeof obj.workspace === 'string' && obj.workspace.trim() ? obj.workspace.trim() : ''
    const normalizedWs = rawWorkspace ? outboxWorkspace(this.normalizeRouterWorkspace(rawWorkspace)) : ''
    const result = this.outboxRelay.consumePushClaim({
      nonce: rawNonce,
      surface,
      clientSessionId,
      normalizedWorkspace: normalizedWs,
    })
    if (result.status === 'not_found') {
      sendJson(res, 404, { error: result.error })
      return
    }
    if (result.status === 'forbidden') {
      sendJson(res, 403, { error: result.error })
      return
    }
    sendJson(res, 200, result.claim)
  }

  private markWindowRouterSessionIdle(surface: PoolKey, clientSessionId: string): void {
    const existing = this.domain.store.getRouterSession(surface, clientSessionId)
    if (!existing || existing.status !== 'active') return
    this.domain.store.upsertRouterSession({
      ...existing,
      status: 'idle',
      updatedAt: new Date().toISOString(),
    })
    if (!this.stopped) this.drainOutbox()
  }

  drainOutbox(): void {
    if (!this.stopped) this.outboxRelay.drainOutbox()
  }
}
