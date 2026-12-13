/** @author Pjh 父子工单（Subagent / Agent Team）持久化关系、权限单调收敛校验与调度元数据。 */
import { isAbsolute, relative, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { isNoWorkspace, type AccessMode, type GitDeliveryMode, type TicketStatus } from './contracts.ts'
import type { Store, TicketIndexRow } from './store.ts'

export interface TicketSchedulingMeta {
  readonly priority: number
  readonly budgetTokens?: number | null
  readonly complexity?: 'simple' | 'standard' | 'complex' | null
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

function canonicalDir(dir: string): string {
  if (isNoWorkspace(dir)) return dir
  const abs = resolve(dir)
  try { return realpathSync(abs) } catch { return abs }
}

function isInsideOrSame(childDir: string, parentDir: string): boolean {
  const rel = relative(canonicalDir(parentDir), canonicalDir(childDir))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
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
): void {
  if (SPAWN_BLOCKED_STATUSES.has(parent.status) || parent.stopTarget !== null) {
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
  } else if (isNoWorkspace(child.workspace) || !isInsideOrSame(child.workspace, parent.workspaceDir)) {
    throw new Error(`子工单目录必须位于父工单目录 (${parent.workspaceDir}) 范围之内`)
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

export function getTicketMeta(store: Store, ticketId: string): TicketSchedulingMeta {
  const raw = store.getDoc<Partial<TicketSchedulingMeta>>('ticket_meta', ticketId)
  return {
    priority: normalizePriority(raw?.priority),
    budgetTokens: typeof raw?.budgetTokens === 'number' && Number.isFinite(raw.budgetTokens) ? Math.trunc(raw.budgetTokens) : null,
    complexity: raw?.complexity === 'simple' || raw?.complexity === 'standard' || raw?.complexity === 'complex'
      ? raw.complexity : null,
  }
}

export function saveTicketMeta(store: Store, ticketId: string, meta: Partial<TicketSchedulingMeta>): void {
  const current = getTicketMeta(store, ticketId)
  store.saveDoc('ticket_meta', ticketId, {
    priority: meta.priority !== undefined ? normalizePriority(meta.priority) : current.priority,
    budgetTokens: meta.budgetTokens !== undefined ? meta.budgetTokens : current.budgetTokens,
    complexity: meta.complexity !== undefined ? meta.complexity : current.complexity,
  })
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
