/** @author Pjh */
import {
  key,
  threadKey,
  type ChannelRef,
  type Engine,
  type ThreadRef,
  type Trigger,
} from '../../vendor/deepseek/core/index.ts'
import {
  executionPoolSupportsNoWorkspace,
  isNoWorkspace,
  NO_WORKSPACE_SCOPE,
  parseAccessMode,
  parseAgentRole,
  parseExecutionPoolKey,
  parseGitDeliveryMode,
  parsePoolKey,
  resolveDefaultExecutionPool,
  type AccessMode,
  type AgentRole,
  type ChannelContext,
  type ExecutionPoolKey,
  type GitDeliveryMode,
  type HostRoutingSettings,
  type PoolKey,
  type TaskInput,
  type TicketView,
} from '../contracts.ts'
import type { AssessmentRef, EventRecord, RequirementRecord } from '../domain.ts'
import { assertModelAndEffortConsistent, resolveModelAndEffort } from '../model-evidence.ts'
import { inspectNestedIndependentGitRepo } from '../nested-workspace.ts'
import { normalizeWorkTitle } from '../privacy-guard.ts'
import type { Store, TicketIndexRow } from '../store.ts'
import { assertNoDependencyCycle, saveTicketMeta } from '../subtasks.ts'
import type { WorkspaceManager } from '../workspace-manager.ts'
import { isSelfCoordinatorRepo } from './scheduling.ts'
import { parseThreadRef } from './threads-assessment.ts'

const localThread = (id: string): ThreadRef => ({ source: 'local', id })
const bounded = (text: string, length = 360): string => text.length > length ? `${text.slice(0, length)}…` : text

function requiredText(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
}

function buildChannelRef(channel: ChannelContext, workspaceDir: string): ChannelRef {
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

export interface SubmitInput {
  opId: string
  workspace?: string | null
  originWorkspace?: string | null
  repoCommonDir?: string | null
  message: string
  tasks: readonly TaskInput[]
  channel?: ChannelContext
  eventRef?: string
  threads?: readonly string[]
}

export interface CreateTicketsInput {
  workspaceDir: string
  originWorkspace?: string | null
  repoCommonDir: string
  eventId: string
  tasks: readonly TaskInput[]
  origin: { readonly kind: 'user' | 'precheck' | 'assessment' }
    | { readonly kind: 'review'; readonly assessment: AssessmentRef }
  surface: PoolKey
  clientSessionId: string
  channelRef: ChannelRef
  extraThreads?: readonly ThreadRef[]
}

export interface SubmitContext {
  readonly store: Store
  readonly engine: Engine
  readonly workspaces?: WorkspaceManager
  readonly selfRepoDirs: readonly string[]
  readonly settings: HostRoutingSettings
  readonly now: () => string
  readonly resolveSubmitWorkspace: (raw?: string | null) => string
  readonly normalizeWorkspace: (path: string) => string
  readonly operation: <T>(id: string, scope: string, apply: () => T, intent?: unknown) => T
  readonly getEventRecord: (id: string) => EventRecord | undefined
  readonly saveEventRecord: (event: EventRecord, threads: readonly ThreadRef[]) => void
  readonly isEventRetracted: (eventId: string | null | undefined) => boolean
  readonly isEventHandled: (eventId: string | null | undefined) => boolean
  readonly markEventHandled: (eventId: string, handledBy: string) => boolean
  readonly requireTicket: (idOrCoreId: string) => TicketIndexRow
  readonly makeTrigger: (input: {
    id: string
    threads: ThreadRef[]
    text: string
    eventId: string
    human: boolean
    channel?: ChannelRef
    meta?: Record<string, unknown>
  }) => Trigger
  readonly appendRequirement: (ticketId: string, record: Omit<RequirementRecord, 'text'>) => void
  readonly view: (row: TicketIndexRow) => TicketView
}

export function submit(ctx: SubmitContext, input: SubmitInput): TicketView[] {
  const surface = input.channel ? parsePoolKey(input.channel.surface, 'surface') : ctx.settings.defaultSurface
  const workspaceDir = ctx.resolveSubmitWorkspace(input.workspace)
  let originWorkspace: string | null = null
  if (input.originWorkspace?.trim()) {
    const normalizedOrigin = ctx.normalizeWorkspace(input.originWorkspace)
    if (normalizedOrigin !== workspaceDir) {
      const nested = inspectNestedIndependentGitRepo(
        normalizedOrigin,
        workspaceDir,
        ctx.workspaces ? dir => ctx.workspaces!.inspectWorkspace(dir) : undefined,
      )
      if (!nested.allowed) {
        throw new Error('目标工作区与当前会话绑定目录不一致')
      }
      originWorkspace = normalizedOrigin
    }
  }
  let repoCommonDir: string
  if (isNoWorkspace(workspaceDir)) {
    const defaultExecPool = resolveDefaultExecutionPool(surface)
    const allExplicitSupported = input.tasks.length > 0 && input.tasks.every(t =>
      t.targetPool !== undefined && executionPoolSupportsNoWorkspace(parseExecutionPoolKey(t.targetPool, 'targetPool')))
    if (!executionPoolSupportsNoWorkspace(defaultExecPool) && !allExplicitSupported) {
      throw new Error(`无目录会话仅支持 AGY CLI 只读执行，当前执行体系 ${defaultExecPool} 不支持无目录工单`)
    }
    if (
      input.repoCommonDir !== undefined
      && input.repoCommonDir !== null
      && !(typeof input.repoCommonDir === 'string' && isNoWorkspace(input.repoCommonDir.trim()))
    ) {
      throw new Error('无目录工单禁止指定物理 repoCommonDir')
    }
    if (input.eventRef !== undefined) {
      throw new Error('无目录工单不支持关联本机目录事件 eventRef')
    }
    repoCommonDir = NO_WORKSPACE_SCOPE
  } else if (input.repoCommonDir !== undefined && input.repoCommonDir !== null) {
    requiredText(input.repoCommonDir, 'repoCommonDir')
    if (isNoWorkspace(input.repoCommonDir.trim())) {
      throw new Error('有目录工单的 repoCommonDir 不能为 sa:no-workspace')
    }
    repoCommonDir = ctx.normalizeWorkspace(input.repoCommonDir)
  } else {
    repoCommonDir = ctx.workspaces ? ctx.workspaces.inspectWorkspace(workspaceDir).repoCommonDir : workspaceDir
  }
  const clientSessionId = input.channel?.clientSessionId?.trim() || 'default'
  const channelRef = buildChannelRef({ surface, clientSessionId }, originWorkspace ?? workspaceDir)

  const ids = ctx.operation(input.opId, `submit:${workspaceDir}:${surface}:${clientSessionId}`, () => {
    const eventId = input.eventRef ? input.eventRef.replace(/^event:/, '') : key('message', input.opId)
    const event = input.eventRef ? ctx.getEventRecord(eventId) : undefined
    if (input.eventRef && ctx.isEventRetracted(eventId)) {
      throw new Error(`事件 ${input.eventRef} 已撤回，禁止建单`)
    }
    if (input.eventRef && (event?.source !== 'event' || event.workspace !== workspaceDir)) {
      throw new Error('预查工单需要关联同目录的本机事件')
    }
    if (event) {
      const disp = event.triggerId ? ctx.store.triggers.disposition(event.triggerId) : undefined
      const returned = new Set(disp?.handbacks?.map(item => item.ticketId) ?? [])
      const subscribed = Boolean(disp?.fanout.some(cid => !returned.has(cid) && !(disp.context ?? []).includes(cid)))
      if (subscribed) throw new Error('事件已交给订阅工单')
      if (ctx.isEventHandled(event.id)) {
        throw new Error(`事件 ${input.eventRef} 已处理，禁止重复建单`)
      }
      const existing = ctx.store.listTicketIndices()
        .filter(row => row.eventId === eventId)
        .map(row => row.id)
      if (existing.length) return existing
      if (!ctx.markEventHandled(event.id, `foreground_submit:${surface}:${clientSessionId}`)) {
        throw new Error(`事件 ${input.eventRef} 已处理，禁止重复建单`)
      }
      if (event.triggerId && returned.size > 0) {
        const trig = ctx.store.triggers.get(event.triggerId)
        if (trig) {
          const cand = ctx.engine.candidate(trig.id)
          if (cand) {
            ctx.engine.decide(trig.id, { evalId: cand.evalId, kind: 'ignore', reason: '已由前台关联 eventRef 另建工单认领' })
          } else {
            const th = trig.threads[0] ? ctx.store.threads.get(threadKey(trig.threads[0])) : undefined
            if (th?.pending.includes(trig.id)) {
              ctx.store.threads.save({ ...th, pending: th.pending.filter(id => id !== trig.id) })
            }
          }
        }
      }
    } else {
      requiredText(input.message, '原始消息')
      ctx.saveEventRecord({
        id: eventId,
        workspace: workspaceDir,
        source: 'user',
        summary: bounded(input.message),
        text: input.message,
        at: ctx.now(),
      }, [])
    }
    const submitThreads = (input.threads ?? []).map(parseThreadRef)
    return createTickets(ctx, {
      workspaceDir,
      ...(originWorkspace ? { originWorkspace } : {}),
      repoCommonDir,
      eventId,
      tasks: input.tasks,
      origin: { kind: event ? 'precheck' : 'user' },
      surface,
      clientSessionId,
      channelRef,
      extraThreads: submitThreads,
    })
  }, {message:input.message, tasks:input.tasks, eventRef:input.eventRef, threads:input.threads, repoCommonDir})
  return ids.map(id => ctx.view(ctx.requireTicket(id)))
}

function resolveTargetPool(
  surface: PoolKey,
  _role: AgentRole,
  _accessMode: AccessMode,
  targetPool?: PoolKey,
  _allowExplicitCrossPool = false,
): ExecutionPoolKey {
  const defaultPool = resolveDefaultExecutionPool(surface)
  if (!targetPool) return defaultPool
  const requested = parseExecutionPoolKey(targetPool, 'targetPool')
  if (requested !== defaultPool) {
    throw new Error(`当前前台 ${surface} 仅允许使用 ${defaultPool} 后台执行池，禁止跨体系混用 ${requested}`)
  }
  return requested
}

export function createTickets(
  ctx: SubmitContext,
  {
    workspaceDir,
    originWorkspace,
    repoCommonDir,
    eventId,
    tasks,
    origin,
    surface,
    clientSessionId,
    channelRef,
    extraThreads = [],
  }: CreateTicketsInput,
): string[] {
  if (!Array.isArray(tasks) || !tasks.length) throw new Error('至少需要一项工作')
  const precheck = origin.kind === 'precheck' || origin.kind === 'review'
  const assessment = origin.kind === 'review' ? origin.assessment : undefined
  const human = origin.kind === 'user'
  const firstSeq = ctx.store.nextTicketSeq()
  const ids = tasks.map((_task, index) => `T-${String(firstSeq + index).padStart(2, '0')}`)
  const aliases = new Map<string, string>()
  const noWorkspace = isNoWorkspace(workspaceDir)
  const parsedTasks = tasks.map((task, index) => {
    requiredText(task.instructions, '工单要求')
    const normalizedTitle = normalizeWorkTitle(task.title, task.instructions)
    requiredText(normalizedTitle, '工单标题')
    const accessMode = parseAccessMode(task.mode)
    const requestedRole = parseAgentRole(task.role)
    const role: AgentRole = precheck ? 'reviewer' : requestedRole
    if ((precheck || role === 'reviewer' || role === 'router' || role === 'watchdog') && accessMode !== 'live_read') {
      throw new Error('只读角色仅允许创建 live_read 工单')
    }
    const poolKey = resolveTargetPool(surface, role, accessMode, task.targetPool, origin.kind === 'user')
    let gitDeliveryMode: GitDeliveryMode
    let isolateWorktree: boolean
    let isolateWorktreeMode: 'auto' | 'always' | 'never'
    if (noWorkspace) {
      if (!executionPoolSupportsNoWorkspace(poolKey)) {
        throw new Error(`执行池 ${poolKey} 不支持无目录会话（仅支持 agy-cli）`)
      }
      if (accessMode !== 'live_read') {
        throw new Error('无目录工单仅支持 live_read 访问模式')
      }
      if (task.isolateWorktree === true) {
        throw new Error('无目录工单不支持 isolateWorktree')
      }
      gitDeliveryMode = task.gitDeliveryMode === undefined
        ? 'local_only'
        : parseGitDeliveryMode(task.gitDeliveryMode)
      if (gitDeliveryMode !== 'local_only') {
        throw new Error('无目录工单仅支持 local_only 交付模式')
      }
      isolateWorktree = false
      isolateWorktreeMode = 'never'
    } else {
      gitDeliveryMode = task.gitDeliveryMode === undefined ? 'local_only' : parseGitDeliveryMode(task.gitDeliveryMode)
      if (gitDeliveryMode !== 'local_only' && accessMode !== 'write') throw new Error('远端交付需要 write 权限')
      if (accessMode === 'write' && task.isolateWorktree === false && isSelfCoordinatorRepo(ctx, workspaceDir)) {
        throw new Error('禁止对 Super Agent 自身仓库设置 isolateWorktree: false，写工单必须在隔离 worktree 中执行')
      }
      const isGitWorkspace = Boolean(ctx.workspaces?.inspectWorkspace(workspaceDir).isGitRepo)
      if (accessMode === 'write' && isGitWorkspace) {
        isolateWorktreeMode = 'always'
        isolateWorktree = true
      } else {
        isolateWorktreeMode = task.isolateWorktree === true ? 'always' : task.isolateWorktree === false ? 'never' : 'auto'
        isolateWorktree = task.isolateWorktree === true
      }
    }
    if (task.key !== undefined) {
      requiredText(task.key, '批内工单标识')
      if (/^T-\d+$/i.test(task.key) || aliases.has(task.key)) throw new Error(`不可用的批内工单标识 ${task.key}`)
      aliases.set(task.key, ids[index]!)
    }
    const deps = task.dependencies
    if (deps !== undefined && (!Array.isArray(deps) || deps.some((depId: unknown) => typeof depId !== 'string'))) {
      throw new Error('工单依赖应为工单标识数组')
    }
    const rawDependencies: string[] = deps ? [...deps] : []
    return {
      normalizedTitle,
      task,
      accessMode,
      role,
      poolKey,
      gitDeliveryMode,
      isolateWorktree,
      isolateWorktreeMode,
      rawDependencies,
    }
  })

  const dependencies: string[][] = parsedTasks.map(({ rawDependencies }) => [...new Set(rawDependencies.map((dependency: string) => {
    const depId = aliases.get(dependency) ?? dependency.toUpperCase()
    if (ids.includes(depId)) return depId
    const existing = ctx.requireTicket(depId)
    if (noWorkspace !== isNoWorkspace(existing.workspaceDir)) {
      throw new Error(`禁止跨无目录会话与物理工作区建立工单依赖 (${depId})`)
    }
    if (!noWorkspace && existing.repoCommonDir !== repoCommonDir && existing.workspaceDir !== workspaceDir) {
      throw new Error(`依赖 ${depId} 属于其他仓库工作区`)
    }
    return depId
  }))])

  const incoming = new Map(ids.map((id, index) => [id, dependencies[index]!]))
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error(`工单依赖形成循环 ${id}`)
    if (visited.has(id) || !incoming.has(id)) return
    visiting.add(id)
    for (const dependency of incoming.get(id)!) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)

  const event = ctx.getEventRecord(eventId)
  for (const [index, entry] of parsedTasks.entries()) {
    const id = ids[index]!
    const thread = localThread(id)
    const taskThreads = (entry.task.threads ?? []).map(parseThreadRef)
    const allThreads = [thread, ...extraThreads, ...taskThreads].filter((ref, pos, arr) =>
      arr.findIndex(item => item.source === ref.source && item.id === ref.id) === pos,
    )
    const text = entry.task.instructions === event?.text ? '' : entry.task.instructions
    const trigger = ctx.makeTrigger({
      id: key('split', eventId, id),
      threads: allThreads,
      text,
      eventId,
      human,
      channel: channelRef,
    })
    const existingThreads = ctx.store.getDoc<string[]>('event_threads', eventId) ?? []
    const updatedThreads = [...existingThreads]
    for (const ref of allThreads) {
      const tk = threadKey(ref)
      if (!updatedThreads.includes(tk)) updatedThreads.push(tk)
    }
    if (updatedThreads.length !== existingThreads.length) {
      ctx.store.saveDoc('event_threads', eventId, updatedThreads)
    }
    if (assessment) ctx.store.triggers.save(trigger)
    else ctx.engine.receive(trigger)
    const decision = ctx.engine.decide(assessment?.triggerId ?? trigger.id, {
      ...(assessment ? {evalId: assessment.evalId} : {}),
      kind: 'accept',
      title: entry.normalizedTitle,
      scope: entry.accessMode,
      reason: human ? '用户明确派工' : precheck ? '本机事件预查' : '后台事件评估',
      ...(!human ? { rules: ['local-precheck'] } : {}),
    })
    if (!decision.ticketId) throw new Error(`Engine 未创建工单 ${id}`)
    if (assessment) ctx.engine.attach(decision.ticketId, trigger.id)
    const at = ctx.now()
    ctx.store.insertTicketIndex({
      seq: firstSeq + index,
      id,
      coreId: decision.ticketId,
      surface,
      poolKey: entry.poolKey,
      clientSessionId,
      repoCommonDir,
      workspaceDir,
      isolateWorktree: entry.isolateWorktree,
      title: entry.normalizedTitle,
      role: entry.role,
      accessMode: entry.accessMode,
      gitDeliveryMode: entry.gitDeliveryMode,
      status: 'queued',
      requirementsVersion: 1,
      activeAssignmentId: null,
      activeGeneration: 0,
      launchAttemptId: null,
      gateRetries: 0,
      dependencies: dependencies[index]!,
      stopTarget: null,
      waitReason: null,
      summary: null,
      latestReportId: null,
      eventId,
      threadKey: threadKey(thread),
      checkpointAt: null,
      createdAt: at,
      updatedAt: at,
    })
    const specifiedModel = entry.task.model?.trim() || null
    const specifiedProvider = entry.task.provider?.trim() || null
    const specifiedReasoningEffort = entry.task.reasoningEffort ?? null
    assertModelAndEffortConsistent(specifiedModel, specifiedReasoningEffort)
    const entryRoles = ctx.settings.pools[entry.poolKey].roles
    const entryPoolBase = entry.role === 'router' ? entryRoles.router
      : entry.role === 'reviewer' ? (entryRoles.reviewer ?? entryRoles.worker)
      : entry.role === 'watchdog' ? entryRoles.watchdog
      : entryRoles.worker
    resolveModelAndEffort({
      explicitModel: specifiedModel,
      explicitEffort: specifiedReasoningEffort,
      fallbackModel: entryPoolBase.model,
      fallbackEffort: entryPoolBase.reasoningEffort,
    })
    const modelLocked = entry.task.modelLocked ?? Boolean(specifiedModel)
    const account = entry.task.account?.trim() || ctx.settings.pools[entry.poolKey].account?.trim() || null
    assertNoDependencyCycle(ctx.store, id, dependencies[index]!)
    saveTicketMeta(ctx.store, id, {
      originSurface: surface,
      ...(originWorkspace ? { originWorkspace } : {}),
      ...(entry.task.priority !== undefined ? { priority: entry.task.priority } : {}),
      ...(entry.task.budgetTokens !== undefined ? { budgetTokens: entry.task.budgetTokens } : {}),
      ...(entry.task.maxDurationMs !== undefined ? { maxDurationMs: entry.task.maxDurationMs } : {}),
      ...(entry.task.maxSteps !== undefined ? { maxSteps: entry.task.maxSteps } : {}),
      ...(entry.task.complexity !== undefined ? { complexity: entry.task.complexity } : {}),
      ...(specifiedModel !== null ? { specifiedModel } : {}),
      ...(specifiedProvider !== null ? { specifiedProvider } : {}),
      ...(specifiedReasoningEffort !== null ? { specifiedReasoningEffort } : {}),
      ...(modelLocked ? { modelLocked: true } : {}),
      ...(account !== null ? { account } : {}),
      ...(entry.task.allowSubagents === true ? { allowSubagents: true } : {}),
      isolateWorktreeMode: entry.isolateWorktreeMode,
      ...(entry.task.targetPool !== undefined ? { explicitPool: parseExecutionPoolKey(entry.task.targetPool, 'targetPool') } : {}),
    })
    ctx.appendRequirement(id, { version: 1, triggerId: trigger.id, mode: entry.accessMode })
  }
  return ids
}
