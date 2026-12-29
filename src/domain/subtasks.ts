/** @author Pjh */
import { key, type ChannelRef } from '../../vendor/deepseek/core/index.ts'
import {
  aggregateTokenUsage,
  parseAccessMode,
  parseAgentRole,
  parseGitDeliveryMode,
  resolveEffectiveExecutionPool,
  type AccessMode,
  type AgentRole,
  type ChannelContext,
  type ChildBlockerView,
  type ExecutionPoolKey,
  type GitDeliveryMode,
  type ReasoningEffort,
  type TicketStatus,
  type TicketView,
} from '../contracts.ts'
import { resolveModelAndEffort } from '../model-evidence.ts'
import { normalizeWorkTitle } from '../privacy-guard.ts'
import type { TicketIndexRow } from '../store.ts'
import {
  assertCanSpawnChild,
  assertNoDependencyCycle,
  getTicketMeta,
  linkChildTicket,
  listChildTicketIds,
  normalizePriority,
  saveTicketMeta,
} from '../subtasks.ts'
import { resolveIsolateWorktreeMode } from './scheduling.ts'
import { createTickets, type SubmitContext } from './submit.ts'

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])
const waitingForThreads = (row: TicketIndexRow) => row.status === 'waiting' && row.activeAssignmentId === null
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

export interface SpawnChildTicketInput {
  opId: string
  parentTicketId: string
  title: string
  instructions: string
  mode?: AccessMode | 'read'
  role?: AgentRole | 'analysis'
  workspace?: string
  gitDeliveryMode?: GitDeliveryMode
  isolateWorktree?: boolean
  priority?: number
  budgetTokens?: number
  complexity?: 'simple' | 'standard' | 'complex'
  model?: string | null
  reasoningEffort?: ReasoningEffort
  modelLocked?: boolean
  dependencies?: readonly string[]
  targetPool?: ExecutionPoolKey
  threads?: readonly string[]
}

export interface SubtasksContext extends SubmitContext {
  readonly isMigrationFrozen: (ticketId: string) => boolean
  readonly assertNotAssessment: (id: string) => void
  readonly evaluateChildBlockers: (parentId: string) => {
    readonly blockers: readonly ChildBlockerView[]
  }
}

export function spawnChildTicket(ctx: SubtasksContext, input: SpawnChildTicketInput): TicketView {
  requiredText(input.opId, '操作编号')
  requiredText(input.parentTicketId, '父工单编号')
  requiredText(input.instructions, '子工单要求')
  const normalizedTitle = normalizeWorkTitle(input.title, input.instructions)
  requiredText(normalizedTitle, '子工单标题')
  const parentRow = ctx.requireTicket(input.parentTicketId)
  if (ctx.isMigrationFrozen(parentRow.id)) {
    throw new Error(`工单 ${parentRow.id} 正在执行体系迁移中，冻结期间禁止旧代派生子工单`)
  }
  const parentMeta = getTicketMeta(ctx.store, parentRow.id)
  const accessMode: AccessMode = parseAccessMode(input.mode ?? parentRow.accessMode)
  const role: AgentRole = parseAgentRole(input.role ?? (accessMode === 'live_read' ? 'reviewer' : 'worker'))
  const gitDeliveryMode: GitDeliveryMode = input.gitDeliveryMode !== undefined
    ? parseGitDeliveryMode(input.gitDeliveryMode)
    : (accessMode === 'write' ? parentRow.gitDeliveryMode : 'local_only')
  const workspace = input.workspace ? ctx.normalizeWorkspace(input.workspace) : parentRow.workspaceDir
  const priority = input.priority !== undefined ? normalizePriority(input.priority) : parentMeta.priority
  const budgetTokens = input.budgetTokens !== undefined ? Math.trunc(input.budgetTokens) : parentMeta.budgetTokens
  const clearingParentModel = input.model !== undefined && !(input.model?.trim() ?? '')
  const resolvedChild = resolveModelAndEffort({
    explicitModel: input.model !== undefined ? (input.model?.trim() || null) : null,
    explicitEffort: input.reasoningEffort ?? null,
    fallbackModel: clearingParentModel ? null : (parentMeta.specifiedModel ?? null),
    fallbackEffort: clearingParentModel ? null : (parentMeta.specifiedReasoningEffort ?? null),
  })
  const inheritedModel = resolvedChild.model
  const inheritedProvider = parentMeta.specifiedProvider ?? undefined
  const inheritedEffort = resolvedChild.reasoningEffort
  const inheritedLocked = input.modelLocked ?? parentMeta.modelLocked ?? false
  const inheritedAccount = parentMeta.account ?? undefined
  const dependencies = (input.dependencies ?? []).map(d => d.trim()).filter(Boolean)
  const childId = ctx.operation(input.opId, `spawn-child:${parentRow.id}`, () => {
    const freshParent = ctx.requireTicket(parentRow.id)
    ctx.assertNotAssessment(freshParent.id)
    if (ctx.isMigrationFrozen(freshParent.id)) {
      throw new Error(`工单 ${freshParent.id} 正在执行体系迁移中，冻结期间禁止旧代派生子工单`)
    }
    if (waitingForThreads(freshParent)) {
      throw new Error(`父工单 ${freshParent.id} 正在等待工作 Thread 关闭，不允许派生子工单`)
    }
    assertCanSpawnChild(
      freshParent,
      { workspace, accessMode, gitDeliveryMode, budgetTokens },
      parentMeta,
    )
    for (const depId of dependencies) ctx.requireTicket(depId)
    const eventId = key('subtask-event', freshParent.id, input.opId)
    ctx.saveEventRecord({
      id: eventId,
      workspace,
      source: 'user',
      summary: bounded(input.instructions),
      text: input.instructions,
      at: ctx.now(),
    }, [])
    const parentPool = resolveEffectiveExecutionPool(freshParent.poolKey)
    if (input.targetPool !== undefined && input.targetPool !== parentPool) {
      throw new Error(`子工单禁止跨体系混用执行池（父工单为 ${parentPool}，请求为 ${input.targetPool}）`)
    }
    const effectiveTargetPool = input.targetPool ?? parentPool
    const parentIsolateMode = resolveIsolateWorktreeMode(ctx, freshParent, parentMeta)
    const isolateOpt = input.isolateWorktree !== undefined
      ? input.isolateWorktree
      : (parentIsolateMode === 'always' ? true : parentIsolateMode === 'never' ? false : undefined)
    const [id] = createTickets(ctx, {
      surface: freshParent.surface,
      clientSessionId: freshParent.clientSessionId,
      workspaceDir: workspace,
      ...(parentMeta.originWorkspace ? { originWorkspace: parentMeta.originWorkspace } : {}),
      repoCommonDir: freshParent.repoCommonDir,
      channelRef: buildChannelRef({ surface: freshParent.surface, clientSessionId: freshParent.clientSessionId }, parentMeta.originWorkspace ?? workspace),
      eventId,
      origin: { kind: 'user' },
      tasks: [{
        title: normalizedTitle,
        instructions: input.instructions,
        mode: accessMode,
        role,
        targetPool: effectiveTargetPool,
        gitDeliveryMode,
        ...(isolateOpt !== undefined ? { isolateWorktree: isolateOpt } : {}),
        priority,
        ...(dependencies.length > 0 ? { dependencies } : {}),
        ...(budgetTokens !== null && budgetTokens !== undefined ? { budgetTokens } : {}),
        ...(input.complexity ? { complexity: input.complexity } : {}),
        ...(inheritedModel !== null ? { model: inheritedModel } : {}),
        ...(inheritedProvider ? { provider: inheritedProvider } : {}),
        ...(inheritedEffort !== undefined ? { reasoningEffort: inheritedEffort } : {}),
        ...(inheritedLocked ? { modelLocked: true } : {}),
        ...(inheritedAccount ? { account: inheritedAccount } : {}),
        ...(parentMeta.allowSubagents === true ? { allowSubagents: true } : {}),
        ...(input.threads ? { threads: input.threads } : {}),
      }],
    })
    assertNoDependencyCycle(ctx.store, id!, dependencies, freshParent.id)
    if (input.targetPool === undefined) {
      saveTicketMeta(ctx.store, id!, { explicitPool: null })
    }
    linkChildTicket(ctx.store, freshParent.id, id!)
    return id!
  }, { parentId: parentRow.id, title: input.title, instructions: input.instructions, accessMode, workspace, gitDeliveryMode })
  return ctx.view(ctx.requireTicket(childId))
}

export function getSubtaskTree(ctx: SubtasksContext, parentId: string) {
  const parent = ctx.view(ctx.requireTicket(parentId))
  const children = listChildTicketIds(ctx.store, parent.id)
    .map(id => ctx.store.getTicketIndex(id))
    .filter((row): row is TicketIndexRow => row !== undefined)
    .map(row => ctx.view(row))
  const activeCount = children.filter(c => !TERMINAL_STATUSES.has(c.status)).length
  const failed = children.filter(c => c.status === 'failed').map(c => ({ id: c.id, reason: c.waitReason ?? c.summary ?? '失败' }))
  const childBlockers = ctx.evaluateChildBlockers(parent.id).blockers
  const reports = children.flatMap(c => c.refs.report ? [{ id: c.id, reportRef: c.refs.report, summary: c.summary }] : [])
  const tokenUsage = aggregateTokenUsage([parent.tokenUsage, ...children.map(c => c.tokenUsage)])
  return { parent, children, activeCount, failed, childBlockers, reports, tokenUsage }
}
