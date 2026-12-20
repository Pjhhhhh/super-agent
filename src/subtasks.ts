/** @author Pjh */
import {
  isNoWorkspace,
  isSurfaceKey,
  type AccessMode,
  type ExecutionPoolKey,
  type GitDeliveryMode,
  type ReasoningEffort,
  type SurfaceKey,
  type TicketStatus,
} from './contracts.ts'
import { parseAutoReviewInputFields } from './auto-review.ts'
import { isPathInsideOrSame } from './paths.ts'
import type { Store, TicketIndexRow } from './store.ts'

export interface TicketSchedulingMeta {
  readonly priority: number
  readonly budgetTokens?: number | null
  readonly complexity?: 'simple' | 'standard' | 'complex' | null
  readonly specifiedModel?: string | null
  readonly specifiedProvider?: string | null
  readonly specifiedReasoningEffort?: ReasoningEffort | null
  readonly modelLocked?: boolean
  readonly account?: string | null
  readonly humanPriority?: number
  readonly originSurface?: SurfaceKey | null
  readonly reviewRequired?: boolean
  readonly reviewTargetTicketId?: string | null
  readonly autoReview?: boolean
  readonly reviewerCount?: number | null
  readonly maxReworkRounds?: number | null
  readonly autoReviewReworksUsed?: number
  readonly autoReviewRequirementBaseVersion?: number
  readonly autoReviewBatchId?: string | null
  readonly autoReviewSeatIndex?: number | null
  readonly autoReviewTargetWorktreePath?: string | null
  readonly autoReviewTargetRepoCommonDir?: string | null
  readonly autoReviewBaseCommit?: string | null
  readonly autoReviewVerifiedCommit?: string | null
  readonly autoReviewTargetGeneration?: number | null
  readonly autoReviewWorktreeDev?: string | null
  readonly autoReviewWorktreeIno?: string | null
  readonly explicitPool?: ExecutionPoolKey | null
  readonly explicitOldPoolReauthorizedAt?: string | null
  readonly previousModelLock?: {
    readonly poolKey: ExecutionPoolKey
    readonly model?: string | null
    readonly reasoningEffort?: ReasoningEffort | null
    readonly replacedAt: string
  } | null
}

const ACCESS_MODE_RANK: Readonly<Record<AccessMode, number>> = {
  live_read: 0,
  exclusive_exec: 1,
  write: 2,
}

const DELIVERY_MODE_RANK: Readonly<Record<GitDeliveryMode, number>> = {
  local_only: 0,
  push_pr: 1,
  auto_merge_authorized: 2,
}

const TERMINAL_STATUSES = new Set<TicketStatus>(['completed', 'cancelled', 'failed'])
const SPAWN_BLOCKED_STATUSES = new Set<TicketStatus>([
  'pause_requested', 'paused', 'cancel_requested', 'cancelled', 'needs_reconcile', 'completed', 'failed',
])

function isInsideOrSame(childDir: string, parentDir: string): boolean {
  if (isNoWorkspace(childDir) || isNoWorkspace(parentDir)) return childDir === parentDir
  return isPathInsideOrSame(childDir, parentDir)
}

export function normalizePriority(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-10, Math.min(100, Math.trunc(value)))
}

export function assertCanSpawnChild(
  parent: TicketIndexRow,
  child: {
    readonly workspace: string
    readonly accessMode: AccessMode
    readonly gitDeliveryMode: GitDeliveryMode
    readonly budgetTokens?: number | null
  },
  parentMeta: TicketSchedulingMeta,
  options?: {
    readonly allowedWorktreePath?: string
  },
): void {
  const blockedAutoReviewVerifying = parent.status === 'verifying'
    && parentMeta.autoReview === true
    && options?.allowedWorktreePath === undefined
  if (SPAWN_BLOCKED_STATUSES.has(parent.status) || blockedAutoReviewVerifying || parent.stopTarget !== null) {
    throw new Error(`父工单 ${parent.id} 当前状态 (${parent.status}) 不允许派生子工单`)
  }
  if (ACCESS_MODE_RANK[child.accessMode] > ACCESS_MODE_RANK[parent.accessMode]) {
    throw new Error(`子工单权限 (${child.accessMode}) 不能高于父工单 (${parent.accessMode})`)
  }
  if (DELIVERY_MODE_RANK[child.gitDeliveryMode] > DELIVERY_MODE_RANK[parent.gitDeliveryMode]) {
    throw new Error(`子工单交付模式 (${child.gitDeliveryMode}) 不能高于父工单 (${parent.gitDeliveryMode})`)
  }
  if (isNoWorkspace(parent.workspaceDir)) {
    if (!isNoWorkspace(child.workspace) || child.accessMode !== 'live_read') {
      throw new Error('无目录父工单仅能派生无目录只读子工单')
    }
  } else {
    const exactAllowedWorktree = options?.allowedWorktreePath !== undefined
      && child.accessMode === 'live_read'
      && child.workspace === options.allowedWorktreePath
    if (isNoWorkspace(child.workspace) || (!exactAllowedWorktree && !isInsideOrSame(child.workspace, parent.workspaceDir))) {
      throw new Error(`子工单目录必须位于父工单目录 (${parent.workspaceDir}) 范围之内`)
    }
  }
  if (
    parentMeta.budgetTokens !== undefined && parentMeta.budgetTokens !== null
    && child.budgetTokens !== undefined && child.budgetTokens !== null
    && child.budgetTokens > parentMeta.budgetTokens
  ) {
    throw new Error(`子工单 Token 预算 (${child.budgetTokens}) 不能超过父工单预算 (${parentMeta.budgetTokens})`)
  }
}

export function getParentTicketId(store: Store, ticketId: string): string | null {
  return store.getDoc<string>('subtask_parent', ticketId) ?? null
}

export function listChildTicketIds(store: Store, parentId: string): string[] {
  return store.getDoc<string[]>('subtask_children', parentId) ?? []
}

export function linkChildTicket(store: Store, parentId: string, childId: string): void {
  const existing = listChildTicketIds(store, parentId)
  if (!existing.includes(childId)) {
    store.saveDoc('subtask_children', parentId, [...existing, childId])
  }
  store.saveDoc('subtask_parent', childId, parentId)
}

function parseEffort(value: unknown): ReasoningEffort | null {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max'
    ? value
    : null
}

function parseOptionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function getTicketMeta(store: Store, ticketId: string): TicketSchedulingMeta {
  const raw = store.getDoc<Partial<TicketSchedulingMeta>>('ticket_meta', ticketId)
  const autoParsed = (() => {
    try {
      return parseAutoReviewInputFields({
        autoReview: raw?.autoReview === true ? true : undefined,
        ...(raw?.autoReview === true && raw?.reviewerCount !== null && raw?.reviewerCount !== undefined ? { reviewerCount: raw.reviewerCount } : {}),
        ...(raw?.autoReview === true && raw?.maxReworkRounds !== null && raw?.maxReworkRounds !== undefined ? { maxReworkRounds: raw.maxReworkRounds } : {}),
      })
    } catch {
      return { autoReview: false, reviewerCount: null, maxReworkRounds: null }
    }
  })()
  return {
    priority: normalizePriority(raw?.priority),
    budgetTokens: typeof raw?.budgetTokens === 'number' && Number.isFinite(raw.budgetTokens) ? Math.trunc(raw.budgetTokens) : null,
    complexity: raw?.complexity === 'simple' || raw?.complexity === 'standard' || raw?.complexity === 'complex'
      ? raw.complexity : null,
    specifiedModel: parseOptionalText(raw?.specifiedModel),
    specifiedProvider: parseOptionalText(raw?.specifiedProvider),
    specifiedReasoningEffort: parseEffort(raw?.specifiedReasoningEffort),
    modelLocked: raw?.modelLocked === true,
    account: parseOptionalText(raw?.account),
    humanPriority: typeof raw?.humanPriority === 'number' && Number.isFinite(raw.humanPriority) ? Math.max(0, Math.trunc(raw.humanPriority)) : 0,
    originSurface: isSurfaceKey(raw?.originSurface) ? raw.originSurface : null,
    reviewRequired: raw?.reviewRequired === true,
    reviewTargetTicketId: parseOptionalText(raw?.reviewTargetTicketId)?.toUpperCase() ?? null,
    autoReview: autoParsed.autoReview,
    reviewerCount: autoParsed.reviewerCount,
    maxReworkRounds: autoParsed.maxReworkRounds,
    autoReviewReworksUsed: typeof raw?.autoReviewReworksUsed === 'number' && Number.isSafeInteger(raw.autoReviewReworksUsed) && raw.autoReviewReworksUsed >= 0
      ? raw.autoReviewReworksUsed : 0,
    autoReviewRequirementBaseVersion: typeof raw?.autoReviewRequirementBaseVersion === 'number' && Number.isSafeInteger(raw.autoReviewRequirementBaseVersion) && raw.autoReviewRequirementBaseVersion >= 1
      ? raw.autoReviewRequirementBaseVersion : 1,
    autoReviewBatchId: parseOptionalText(raw?.autoReviewBatchId),
    autoReviewSeatIndex: typeof raw?.autoReviewSeatIndex === 'number' && Number.isSafeInteger(raw.autoReviewSeatIndex) && raw.autoReviewSeatIndex >= 0
      ? raw.autoReviewSeatIndex : null,
    autoReviewTargetWorktreePath: parseOptionalText(raw?.autoReviewTargetWorktreePath),
    autoReviewTargetRepoCommonDir: parseOptionalText(raw?.autoReviewTargetRepoCommonDir),
    autoReviewBaseCommit: parseOptionalText(raw?.autoReviewBaseCommit),
    autoReviewVerifiedCommit: parseOptionalText(raw?.autoReviewVerifiedCommit),
    autoReviewTargetGeneration: typeof raw?.autoReviewTargetGeneration === 'number' && Number.isSafeInteger(raw.autoReviewTargetGeneration)
      ? raw.autoReviewTargetGeneration : null,
    autoReviewWorktreeDev: parseOptionalText(raw?.autoReviewWorktreeDev),
    autoReviewWorktreeIno: parseOptionalText(raw?.autoReviewWorktreeIno),
    explicitPool: raw?.explicitPool === 'agy-cli' || raw?.explicitPool === 'codex-cli' ? raw.explicitPool : null,
    explicitOldPoolReauthorizedAt: parseOptionalText(raw?.explicitOldPoolReauthorizedAt),
    previousModelLock: raw?.previousModelLock && (raw.previousModelLock.poolKey === 'agy-cli' || raw.previousModelLock.poolKey === 'codex-cli')
      ? {
          poolKey: raw.previousModelLock.poolKey,
          model: parseOptionalText(raw.previousModelLock.model),
          reasoningEffort: parseEffort(raw.previousModelLock.reasoningEffort),
          replacedAt: parseOptionalText(raw.previousModelLock.replacedAt) ?? '',
        }
      : null,
  }
}

export function saveTicketMeta(store: Store, ticketId: string, meta: Partial<TicketSchedulingMeta>): void {
  const current = getTicketMeta(store, ticketId)
  const nextAutoReview = meta.autoReview !== undefined ? meta.autoReview : current.autoReview
  const nextReviewerCount = meta.reviewerCount !== undefined ? meta.reviewerCount : current.reviewerCount
  const nextMaxReworkRounds = meta.maxReworkRounds !== undefined ? meta.maxReworkRounds : current.maxReworkRounds
  const validatedAuto = (
    meta.autoReview !== undefined
    || meta.reviewerCount !== undefined
    || meta.maxReworkRounds !== undefined
  )
    ? parseAutoReviewInputFields({
        autoReview: nextAutoReview,
        ...(nextReviewerCount !== null && nextReviewerCount !== undefined ? { reviewerCount: nextReviewerCount } : {}),
        ...(nextMaxReworkRounds !== null && nextMaxReworkRounds !== undefined ? { maxReworkRounds: nextMaxReworkRounds } : {}),
      })
    : {
        autoReview: current.autoReview ?? false,
        reviewerCount: current.reviewerCount ?? null,
        maxReworkRounds: current.maxReworkRounds ?? null,
      }
  store.saveDoc('ticket_meta', ticketId, {
    priority: meta.priority !== undefined ? normalizePriority(meta.priority) : current.priority,
    budgetTokens: meta.budgetTokens !== undefined ? meta.budgetTokens : current.budgetTokens,
    complexity: meta.complexity !== undefined ? meta.complexity : current.complexity,
    specifiedModel: meta.specifiedModel !== undefined ? meta.specifiedModel : current.specifiedModel,
    specifiedProvider: meta.specifiedProvider !== undefined ? meta.specifiedProvider : current.specifiedProvider,
    specifiedReasoningEffort: meta.specifiedReasoningEffort !== undefined ? meta.specifiedReasoningEffort : current.specifiedReasoningEffort,
    modelLocked: meta.modelLocked !== undefined ? meta.modelLocked : current.modelLocked,
    account: meta.account !== undefined ? meta.account : current.account,
    humanPriority: meta.humanPriority !== undefined ? meta.humanPriority : current.humanPriority,
    originSurface: meta.originSurface !== undefined ? meta.originSurface : current.originSurface,
    reviewRequired: meta.reviewRequired !== undefined ? meta.reviewRequired : current.reviewRequired,
    reviewTargetTicketId: meta.reviewTargetTicketId !== undefined ? meta.reviewTargetTicketId : current.reviewTargetTicketId,
    autoReview: validatedAuto.autoReview,
    reviewerCount: validatedAuto.reviewerCount,
    maxReworkRounds: validatedAuto.maxReworkRounds,
    autoReviewReworksUsed: meta.autoReviewReworksUsed !== undefined ? meta.autoReviewReworksUsed : current.autoReviewReworksUsed,
    autoReviewRequirementBaseVersion: meta.autoReviewRequirementBaseVersion !== undefined
      ? meta.autoReviewRequirementBaseVersion
      : current.autoReviewRequirementBaseVersion,
    autoReviewBatchId: meta.autoReviewBatchId !== undefined ? meta.autoReviewBatchId : current.autoReviewBatchId,
    autoReviewSeatIndex: meta.autoReviewSeatIndex !== undefined ? meta.autoReviewSeatIndex : current.autoReviewSeatIndex,
    autoReviewTargetWorktreePath: meta.autoReviewTargetWorktreePath !== undefined
      ? meta.autoReviewTargetWorktreePath
      : current.autoReviewTargetWorktreePath,
    autoReviewTargetRepoCommonDir: meta.autoReviewTargetRepoCommonDir !== undefined
      ? meta.autoReviewTargetRepoCommonDir
      : current.autoReviewTargetRepoCommonDir,
    autoReviewBaseCommit: meta.autoReviewBaseCommit !== undefined ? meta.autoReviewBaseCommit : current.autoReviewBaseCommit,
    autoReviewVerifiedCommit: meta.autoReviewVerifiedCommit !== undefined ? meta.autoReviewVerifiedCommit : current.autoReviewVerifiedCommit,
    autoReviewTargetGeneration: meta.autoReviewTargetGeneration !== undefined ? meta.autoReviewTargetGeneration : current.autoReviewTargetGeneration,
    autoReviewWorktreeDev: meta.autoReviewWorktreeDev !== undefined ? meta.autoReviewWorktreeDev : current.autoReviewWorktreeDev,
    autoReviewWorktreeIno: meta.autoReviewWorktreeIno !== undefined ? meta.autoReviewWorktreeIno : current.autoReviewWorktreeIno,
    explicitPool: meta.explicitPool !== undefined ? meta.explicitPool : current.explicitPool,
    explicitOldPoolReauthorizedAt: meta.explicitOldPoolReauthorizedAt !== undefined
      ? meta.explicitOldPoolReauthorizedAt
      : current.explicitOldPoolReauthorizedAt,
    previousModelLock: meta.previousModelLock !== undefined ? meta.previousModelLock : current.previousModelLock,
  })
}

export function isDescendantOf(store: Store, candidateId: string, ancestorId: string): boolean {
  let cursor: string | null = candidateId
  for (let i = 0; i < 32 && cursor; i++) {
    const parent = getParentTicketId(store, cursor)
    if (!parent) return false
    if (parent === ancestorId) return true
    cursor = parent
  }
  return false
}

export function assertNoDependencyCycle(
  store: Store,
  ticketId: string,
  candidateDeps: readonly string[],
  candidateParentId?: string | null,
): void {
  const adj = new Map<string, Set<string>>()
  const addEdge = (from: string, to: string) => {
    if (from === to) throw new Error('检测到循环依赖，禁止建立父子或依赖闭环')
    let next = adj.get(from)
    if (!next) {
      next = new Set<string>()
      adj.set(from, next)
    }
    next.add(to)
  }
  for (const row of store.listTicketIndices()) {
    for (const dep of row.dependencies) addEdge(row.id, dep)
    const parent = getParentTicketId(store, row.id)
    if (parent) addEdge(parent, row.id)
  }
  for (const dep of candidateDeps) addEdge(ticketId, dep)
  if (candidateParentId) addEdge(candidateParentId, ticketId)
  const visited = new Set<string>()
  const stack: string[] = [ticketId]
  while (stack.length > 0) {
    const node = stack.pop()!
    const neighbors = adj.get(node)
    if (!neighbors) continue
    for (const next of neighbors) {
      if (next === ticketId) throw new Error('检测到循环依赖，禁止建立父子或依赖闭环')
      if (!visited.has(next)) {
        visited.add(next)
        stack.push(next)
      }
    }
  }
}

export function listActiveChildren(store: Store, parentId: string): TicketIndexRow[] {
  const active: TicketIndexRow[] = []
  for (const childId of listChildTicketIds(store, parentId)) {
    const child = store.getTicketIndex(childId)
    if (child && !TERMINAL_STATUSES.has(child.status)) {
      active.push(child)
    }
  }
  return active
}
