/** @author Pjh */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { extractAgyTurnUsage } from '../adapters/agy-host.ts'
import { asRecord, firstNonEmptyString } from '../adapters/agy-router-driver.ts'
import {
  DEFAULT_AGY_ROUTER_MODEL,
  DEFAULT_CODEX_ROUTER_MODEL,
  type ChannelContext,
  type ExecutionPoolKey,
  type RoleModel,
} from '../contracts.ts'
import type { FeatureFlags } from '../features.ts'
import { inspectNestedIndependentGitRepo, resolveExplicitNestedGitRepoFromTexts } from '../nested-workspace.ts'
import { canonicalizePath } from '../path-isolation.ts'
import { INTERNAL_ROUTER_PROMPT_PREFIX } from '../window-session-ledger.ts'
import { classifyApprovalOptionIntent } from '../workspace-guard.ts'
import type {
  AppliedRouterOp,
  ResidentRouterContextSnapshot,
  TurnEnvelope,
} from './types.ts'

export const WINDOW_MUTATING_TOOLS = new Set([
  'sa_submit',
  'sa_follow',
  'sa_control',
  'sa_resolve_attention',
  'sa_wait',
  'sa_subscribe',
  'sa_spawn_subtask',
  'sa_takeover',
  'sa_policy',
])
export const READ_ONLY_MEMORY_ACTIONS = new Set(['recall', 'history'])
export const WRITE_MEMORY_ACTIONS = new Set([
  'record',
  'correct',
  'revoke',
  'propose',
  'confirm',
  'forget',
])

export function buildLocalChannelRef(channel: ChannelContext, workspaceDir: string) {
  return {
    source: `local:${channel.surface}`,
    thread: channel.clientSessionId,
    address: {
      surface: channel.surface,
      clientSessionId: channel.clientSessionId,
      workspace: workspaceDir,
    },
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function isMutatingToolCall(toolName: string, args: Record<string, unknown>): boolean {
  if (WINDOW_MUTATING_TOOLS.has(toolName)) return true
  if (toolName === 'sa_memory') {
    const action = typeof args.action === 'string' ? args.action.trim() : ''
    return WRITE_MEMORY_ACTIONS.has(action)
  }
  return false
}

export function extractOpMetadata(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
): AppliedRouterOp {
  const resRec = asRecord(result)
  const sc = asRecord(resRec.structuredContent)
  const ticketObj = asRecord(sc.ticket)
  const ticketsArr = Array.isArray(sc.tickets) ? sc.tickets : []
  const collectedIds = [...new Set(
    ticketsArr
      .map(entry => firstNonEmptyString(asRecord(entry).id))
      .filter(Boolean),
  )]
  const opId = firstNonEmptyString(args.opId, sc.opId) || undefined
  const ticketId = firstNonEmptyString(
    sc.ticketId,
    sc.id && /^T-\d+$/i.test(String(sc.id)) ? sc.id : '',
    ticketObj.id,
    collectedIds[0] ?? '',
    args.ticketId,
    args.id && /^T-\d+$/i.test(String(args.id)) ? args.id : '',
  ) || undefined
  const ticketIds = collectedIds.length > 0
    ? collectedIds
    : (ticketId ? [ticketId] : undefined)
  const attentionId = firstNonEmptyString(sc.attentionId, args.attentionId) || undefined
  return {
    toolName,
    ...(opId ? { opId } : {}),
    ...(ticketId ? { ticketId } : {}),
    ...(ticketIds ? { ticketIds } : {}),
    ...(attentionId ? { attentionId } : {}),
    recordedAt: new Date().toISOString(),
  }
}

export function parseSoftTimeoutEnv(): number | undefined {
  const raw = Number(process.env.SA_ROUTER_TURN_SOFT_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw < 20 || raw > 25_000) return undefined
  return Math.trunc(raw)
}

export function parsePositiveIntEnv(name: string): number | undefined {
  const raw = Number(process.env[name])
  if (!Number.isFinite(raw) || raw < 1) return undefined
  return Math.trunc(raw)
}

export function extractUsageCandidate(payload: unknown): unknown {
  const rec = asRecord(payload)
  if (rec.tokenUsage) return rec.tokenUsage
  if (rec.token_usage) return rec.token_usage
  if (rec.usage) return rec.usage
  const update = asRecord(rec.update)
  if (update.tokenUsage) return update.tokenUsage
  if (update.token_usage) return update.token_usage
  if (update.usage) return update.usage
  const agyTurnUsage = extractAgyTurnUsage(payload)
  if (agyTurnUsage) return agyTurnUsage
  if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'token_usage') {
    return update
  }
  return null
}

export function turnEnvelopeKey(envelope: TurnEnvelope): string {
  if (envelope.kind === 'external_source') {
    return `external:${envelope.sourceScope}\0${envelope.workspace}`
  }
  return `window:${envelope.surface}\0${envelope.clientSessionId}\0${envelope.workspace}`
}

export function applyTurnEnvelopeToToolArgs(
  envelope: TurnEnvelope,
  toolName: string,
  args: Record<string, unknown>,
  defaultMessage?: string,
  defaultTriggerId?: string,
): Record<string, unknown> {
  if (envelope.kind === 'external_source') {
    if (WINDOW_MUTATING_TOOLS.has(toolName)) {
      throw new Error(`external_source 信封禁止调用窗口变更工具 ${toolName} 或伪装用户窗口身份`)
    }
    if (toolName === 'sa_memory') {
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      if (!READ_ONLY_MEMORY_ACTIONS.has(action)) {
        throw new Error(`external_source 信封禁止执行写入型 sa_memory(${action || 'unknown'})`)
      }
    }
    if (args.surface !== undefined || args.clientSessionId !== undefined) {
      throw new Error('external_source 信封禁止传入或伪装用户窗口身份')
    }
    const scoped: Record<string, unknown> = { ...args }
    delete scoped.surface
    delete scoped.clientSessionId
    if (toolName === 'sa_status') {
      scoped.workspace = envelope.workspace
      scoped.all = false
    } else if (toolName === 'sa_read' && scoped.workspace !== undefined) {
      scoped.workspace = envelope.workspace
    }
    return scoped
  }
  if (toolName === 'sa_memory') {
    const memScoped: Record<string, unknown> = { ...args }
    delete memScoped.surface
    delete memScoped.clientSessionId
    delete memScoped.workspace
    if (WRITE_MEMORY_ACTIONS.has(typeof memScoped.action === 'string' ? memScoped.action.trim() : '')) {
      if (typeof memScoped.opId !== 'string' || !memScoped.opId.trim()) memScoped.opId = randomUUID()
      const rawRef = typeof memScoped.sourceRef === 'string' ? memScoped.sourceRef.trim() : ''
      if ((!rawRef || rawRef === 'current') && defaultTriggerId) memScoped.sourceRef = `router-turn:${defaultTriggerId}`
    }
    return memScoped
  }
  const scoped: Record<string, unknown> = {
    ...args,
    surface: envelope.surface,
    clientSessionId: envelope.clientSessionId,
  }
  if (toolName === 'sa_submit') {
    const rawWs = typeof args.workspace === 'string' ? args.workspace.trim() : ''
    const rawTasks = Array.isArray(args.tasks) ? args.tasks : []
    const submitTexts: readonly (string | null | undefined)[] = rawTasks.length > 0
      ? rawTasks.map(t => (typeof asRecord(t).instructions === 'string' ? String(asRecord(t).instructions) : ''))
      : [typeof args.message === 'string' ? args.message : '']
    if (rawWs && rawWs !== '.' && rawWs !== './') {
      const nested = inspectNestedIndependentGitRepo(envelope.workspace, rawWs)
      if (nested.allowed && nested.canonicalTarget) {
        scoped.workspace = nested.canonicalTarget
      } else {
        let matchesBound = false
        try {
          matchesBound = canonicalizePath(rawWs) === canonicalizePath(envelope.workspace)
        } catch {
          matchesBound = false
        }
        const inferred = matchesBound ? resolveExplicitNestedGitRepoFromTexts(envelope.workspace, submitTexts) : { allowed: false }
        scoped.workspace = inferred.allowed && inferred.canonicalTarget ? inferred.canonicalTarget : envelope.workspace
      }
    } else {
      const inferred = resolveExplicitNestedGitRepoFromTexts(envelope.workspace, submitTexts)
      scoped.workspace = inferred.allowed && inferred.canonicalTarget ? inferred.canonicalTarget : envelope.workspace
    }
    if (defaultMessage && (typeof scoped.message !== 'string' || !scoped.message.trim())) {
      scoped.message = defaultMessage
    }
  } else if (toolName === 'sa_status' || toolName === 'sa_open_panel') {
    scoped.workspace = envelope.workspace
    scoped.all = false
  } else if (scoped.workspace !== undefined) {
    scoped.workspace = envelope.workspace
  }
  return scoped
}

export function isQuestionLikeOrAmbiguousForAttention(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (/[?？]/.test(trimmed)) return true
  return /(?:是什么|什么是|为什么|为何|怎么|如何|进度|状态|汇报|总结|查询|暂停|取消|停止|恢复|吗$)/.test(trimmed)
}

export function hasQuestionOrQuoteFraming(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/[?？]/.test(trimmed)) return true
  if (/^["'“”‘’「」『』《》`()（）]|["'“”‘’「」『』《》`()（）]$/.test(trimmed)) return true
  return false
}

export function stripTerminalCommandPunctuation(value: string): string {
  return value.trim().replace(/[。.!！,，;；\s]+$/g, '')
}

export function parseExplicitOptionMatch(
  text: string,
  kind: string,
  options: readonly string[] | null,
): { readonly allow?: boolean; readonly reply: string } | null {
  const trimmed = text.trim()
  if (hasQuestionOrQuoteFraming(trimmed)) return null
  const cleaned = stripTerminalCommandPunctuation(trimmed)
  const lower = cleaned.toLowerCase()
  if (!lower) return null
  if (Array.isArray(options) && options.length > 0) {
    const matched = options.find(opt => stripTerminalCommandPunctuation(opt).toLowerCase() === lower)
    if (matched) {
      if (kind === 'approval') {
        const intent = classifyApprovalOptionIntent(matched)
        if (intent === 'allow') return { allow: true, reply: trimmed }
        if (intent === 'deny') return { allow: false, reply: trimmed }
      }
      return { reply: matched.trim() }
    }
  }
  if (kind === 'approval') {
    const intent = classifyApprovalOptionIntent(cleaned)
    if (intent === 'allow') return { allow: true, reply: trimmed }
    if (intent === 'deny') return { allow: false, reply: trimmed }
  }
  return null
}

export function resolveDefaultRouterModel(host: ExecutionPoolKey, candidate?: RoleModel): RoleModel {
  const fallback = host === 'codex-cli' ? DEFAULT_CODEX_ROUTER_MODEL : DEFAULT_AGY_ROUTER_MODEL
  return candidate?.model?.trim() ? { ...candidate, model: candidate.model.trim() } : fallback
}

function formatCompactRouterSnapshot(snapshot: ResidentRouterContextSnapshot, envelopeWorkspace: string) {
  return {
    activeTickets: snapshot.activeTickets.map(t => ({
      id: t.id,
      title: t.title,
      status: t.status,
      mode: t.mode,
      ...(t.workspace !== envelopeWorkspace ? { workspace: t.workspace } : {}),
      ...(t.foregroundRevision > 0 ? { foregroundRevision: t.foregroundRevision } : {}),
      ...(t.waitReason ? { waitReason: t.waitReason } : {}),
    })),
    recentTerminalTickets: snapshot.recentTerminalTickets.map(t => ({
      id: t.id,
      title: t.title,
      status: t.status,
      ...(t.workspace !== envelopeWorkspace ? { workspace: t.workspace } : {}),
      ...(t.foregroundRevision > 0 ? { foregroundRevision: t.foregroundRevision } : {}),
      ...(t.summary ? { summary: t.summary.length > 120 ? `${t.summary.slice(0, 120)}…` : t.summary } : {}),
    })),
    pendingAttentions: snapshot.pendingAttentions.map(a => ({
      id: a.id,
      ticketId: a.ticketId,
      title: a.title,
      kind: a.kind,
      prompt: a.prompt,
      ...(a.workspace !== envelopeWorkspace ? { workspace: a.workspace } : {}),
      ...(a.foregroundRevision > 0 ? { foregroundRevision: a.foregroundRevision } : {}),
      ...(a.options?.length ? { options: a.options } : {}),
      ...(a.deferred === true ? { deferred: true } : {}),
    })),
  }
}

export function buildResidentRouterPrompt(input: {
  readonly envelope: TurnEnvelope
  readonly items: readonly { readonly triggerId: string; readonly text: string }[]
  readonly snapshot: ResidentRouterContextSnapshot
  readonly routerHost?: ExecutionPoolKey
  readonly previousClientSessionId?: string | null
  readonly continuityLines?: readonly string[]
  readonly includeStaticInstructions?: boolean
  readonly features?: Partial<FeatureFlags>
}): string {
  const isCodexTarget = input.envelope.kind === 'window'
    ? input.envelope.surface === 'codex-cli'
    : input.routerHost === 'codex-cli'
  const hostTmpDir = isCodexTarget ? '.codex/tmp/<ticketId>/' : '.gemini/tmp/<ticketId>/'
  const hostQuarantineDir = isCodexTarget ? '.codex/quarantine/' : '.gemini/quarantine/'
  const includeMemory = input.features === undefined || input.features.decisionMemory === true
  const includeTakeover = input.features === undefined || input.features.crossSurfaceTakeover === true
  const includeCodexPool = input.features === undefined || input.features.codexSurface === true || isCodexTarget
  const includeStatic = input.includeStaticInstructions !== false

  const lines: string[] = includeStatic
    ? [
        `${INTERNAL_ROUTER_PROMPT_PREFIX}（守护进程内的独立后台协调会话，与用户前台聊天窗口物理分离）。`,
        '三层架构真源：前台聊天窗口（AGY App / CLI）在 auto-route 模式下仅作输入与展示终端，前台所选对话模型由 Hook 拦截不参与推理（仅 passthrough 或 /direct 模式才生效）；你是独立常驻的轻量协调层；后台 Worker 是隔离工作区执行池。回答用户关于模型或架构的提问时严禁混淆前台窗口与 Router。',
        '你仅能通过 super-agent-router MCP 服务的 sa_* 协调工具查询状态、派单、追加、控制工单与答复 Attention；严禁修改文件或执行 Shell。',
        '服务端已通过单轮请求信封锁死当前窗口身份与工作目录，调用工具时默认省略 workspace 沿用当前目录；仅当用户明确指定当前工作区内部某个嵌套独立 Git 仓库目录时，在 sa_submit 传入该嵌套目录作为 workspace，严禁试图切换到当前工作区之外的目录或其他窗口。',
        `临时目录与安全清理规范：临时产物放 ${hostTmpDir}，隔离目录为 ${hostQuarantineDir}；派单涉及临时文件时要求 Worker 完工前关闭临时进程并安全清理本工单新建产物（严禁递归永久删除；失败或待排障现场保留）。`,
        `删除授权与凭据隔离：既有文件、历史数据与备份默认保护；若用户明确指名删除特定目标则在该范围内直接执行（优先移入废纸篓或 ${hostQuarantineDir}），无需重复发起 sa_worker_attention 反问；严格遵守 admin/ 与 backups/ 隔离，严禁读取或泄露管理凭证。`,
        '面向用户简洁直接回复，普通聊天或概念问答直接回答且绝不创建工单；派单标题用“动作+对象+预期结果”概括。向用户汇报进展、接单或结果时一律使用任务标题概括，禁止在面向用户的回复中暴露内部 T-编号。',
        '完整保留用户约束：用户指定的每一个 /skill、模型、推理档位、工具与交付限制必须原样写入 sa_submit / sa_follow 的 instructions，严禁擅自删减。',
        '建单分流约束：纯问答、原设计求证或方案未拍板的探索性讨论直接回答，或仅建轻量的 mode="live_read" 只读调研单；明确改法或用户已明确交办具体开发、修改任务（含要求开始前先确认方案的任务）时立即调用 sa_submit 创建后台工单并将确认要求写入 instructions，严禁 Router 在已明确交办时只反问不建单。',
        '多意图与原子停止约束：若用户输入同时包含多意图，同一回合内按顺序调用对应工具（例如 sa_resolve_attention + sa_follow，或 sa_control + sa_status，按工作目标语义识别目标，无需编号）；当用户同时表达拒绝当前审批并停止/取消任务（或停止全部 Worker）时，直接对目标工单调用 sa_control(action="cancel")（服务端会自动撤回待决审批并停机），严禁先调用 sa_resolve_attention(allow=false) 唤醒 Worker。',
        '状态准确约束：回复中的工单状态与并发排队说明必须基于工具调用返回后的最新状态，严禁凭派单/恢复前的旧锁状态推测或预测后续执行顺序。',
        includeCodexPool
          ? '执行体系隔离约束：codex-cli 前台仅允许使用 codex-cli 后台池，agy-app 与 agy-cli 前台仅允许使用 agy-cli 后台池；调用 sa_submit 或 sa_spawn_subtask 时省略 targetPool，严禁跨体系指定 targetPool。'
          : '执行池约束：当前入口统一使用 agy-cli 后台执行池，调用 sa_submit 或 sa_spawn_subtask 时省略 targetPool。',
        includeTakeover
          ? '跨窗归属与接管约束：仅操作当前窗口信封持有的工单，严禁自动对其他窗口的工单调用 sa_follow 或擅自接管；仅当用户明确要求将其他窗口任务转交本窗时才可调用 sa_takeover，并在回复中明示已从原窗口接管。'
          : '跨窗归属约束：仅操作当前窗口信封持有的工单，严禁自动对其他窗口的工单调用 sa_follow 或擅自接管。',
        '可恢复控制约定：状态为 paused、failed 或已静默 needs_reconcile 的工单，用户要求恢复/重试或取消时均可调用 sa_control(action="resume" | "cancel") 处理。',
        '工具调用约定：只读/分析/审查传 mode="live_read"（独立审查传 role="reviewer"）；写码传 mode="write"、gitDeliveryMode="local_only"，Git 仓库写单始终在独立 git worktree 隔离执行并在主分支干净时自动变基/快进合入（isolateWorktree: false 仅适用于非 Git 目录）。每项任务按类型标注 complexity（"simple" 简单查询/小改、"standard" 常规开发、"complex" 复杂重构/架构/疑难深度分析），由策略自动分配独立 Worker 模型；仅当用户明确点名模型时才传 model。',
        '子代理授权约定：仅当用户明确要求使用子代理或指定子 Agent 协作时传 allowSubagents: true，其余情况一律省略。',
        ...(isCodexTarget
          ? [`Codex 直达工具约定：可直接调用 mcp__super_agent_router__sa_submit、mcp__super_agent_router__sa_status、mcp__super_agent_router__sa_read、${includeMemory ? 'mcp__super_agent_router__sa_memory、' : ''}mcp__super_agent_router__sa_follow、mcp__super_agent_router__sa_control、mcp__super_agent_router__sa_resolve_attention，无需先执行 ALL_TOOLS.filter 搜索工具。`]
          : [`核心工具参数速查（可直接调用无需先读 schema）：sa_submit({message, workspace?, tasks:[{title, instructions, mode:"live_read"|"write", complexity?:"simple"|"standard"|"complex", gitDeliveryMode?:"local_only", isolateWorktree?:boolean}]})；sa_follow({id, text, mode?, interrupt?:boolean})；sa_status({id?})；sa_read({ref, offset?, limit?})；${includeMemory ? 'sa_memory({action:"recall"|"record"|"correct", scope?:"project"|"session", topic?, text?, expectedRevision?})；' : ''}sa_control({id, action:"pause"|"resume"|"cancel"})；sa_resolve_attention({attentionId, allow?:boolean, reply?})。`]),
        '查询工单进度、耗时、状态或结果详情一律调 sa_status 或 sa_read（严禁在用户仅询问进度/状态时误调 sa_follow，否则会升版中断在途执行）；仅当用户明确修改或追加任务要求时调 sa_follow（若仅补充后续附加检查、或用户明确要求不打断当前工作待完成后再续跑，传 interrupt: false 以保活前缀缓存；若需立即纠偏改方向或在早期调整同一产物要求以省去重复写测提交，传 interrupt: true 或省略）。答复挂起 Attention 调 sa_resolve_attention；暂停/恢复/取消调 sa_control；除非用户明确要求同步等待，否则绝不调 sa_wait。',
      ]
    : [`${INTERNAL_ROUTER_PROMPT_PREFIX}（续轮，沿用首轮规则与工具约定）。`]
  if (input.envelope.kind === 'window') {
    lines.push(`当前窗口信封: surface=${input.envelope.surface}, clientSessionId=${input.envelope.clientSessionId}, workspace=${input.envelope.workspace}`)
    if (input.previousClientSessionId && input.previousClientSessionId !== input.envelope.clientSessionId) {
      lines.push(includeTakeover
        ? `跨窗切换提醒: 上一回合来自另一窗口(${input.previousClientSessionId})；严禁自动对上一窗口的非本窗工单调用 sa_follow；仅当用户明确要求在本窗接管时才可调用 sa_takeover，且必须在回复中明示已从原窗口接管。`
        : `跨窗切换提醒: 上一回合来自另一窗口(${input.previousClientSessionId})；严禁自动对上一窗口的非本窗工单调用 sa_follow 或擅自接管。`)
    }
  } else {
    lines.push(`当前外部来源信封: sourceScope=${input.envelope.sourceScope}, workspace=${input.envelope.workspace}`)
  }
  const compactSnapshot = formatCompactRouterSnapshot(input.snapshot, input.envelope.workspace)
  if (compactSnapshot.activeTickets.length > 0) {
    lines.push(`活跃工单快照: ${JSON.stringify(compactSnapshot.activeTickets)}`)
  }
  if (compactSnapshot.recentTerminalTickets.length > 0) {
    lines.push(`近期终态快照: ${JSON.stringify(compactSnapshot.recentTerminalTickets)}`)
  }
  if (compactSnapshot.pendingAttentions.length > 0) lines.push(`待决 Attention 快照: ${JSON.stringify(compactSnapshot.pendingAttentions)}`)
  if (input.continuityLines?.length) lines.push(...input.continuityLines)
  if (input.items.length === 1) {
    lines.push(`用户输入:\n${input.items[0]!.text}`)
  } else {
    lines.push(`同信封忙时合批输入 (${input.items.length} 条):`)
    for (let i = 0; i < input.items.length; i++) {
      lines.push(`[${i + 1}] ${input.items[i]!.text}`)
    }
  }
  return lines.join('\n')
}
