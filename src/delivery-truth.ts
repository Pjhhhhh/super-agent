import type { DeliveryStage } from './contracts.ts'

export interface LocalDeliveryRecord {
  readonly merged: boolean
  readonly noNewCommit: boolean
  readonly branchName: string
  readonly baseCommit: string | null
  readonly commit: string | null
  readonly at: string
}

export interface ForgeResultSnapshot {
  readonly pushed?: boolean
  readonly prCreated?: boolean
  readonly prNumber?: number
  readonly merged?: boolean
}

export interface WorkspaceInspectionSnapshot {
  readonly commit?: string | null
  readonly baseCommit?: string | null
}

export interface CompletedDeliveryStageInput {
  readonly accessMode: string
  readonly gitDeliveryMode: string
  readonly isolateWorktree: boolean
  readonly latestReportId: string | null | undefined
  readonly reportAccepted?: boolean
  readonly hasWorktree: boolean
  readonly worktreeBaseCommit?: string | null
  readonly localDelivery?: {
    readonly merged?: boolean
    readonly noNewCommit?: boolean
    readonly baseCommit?: string | null
    readonly commit?: string | null
  } | null
  readonly forgeResult?: ForgeResultSnapshot | null
  readonly workspaceInspection?: WorkspaceInspectionSnapshot | null
  readonly isAncestorInMain?: (commit: string) => boolean
}

export function buildLocalDeliveryRecord(input: {
  readonly fastForwardedLocal: boolean
  readonly branchName: string
  readonly baseCommit: string | null | undefined
  readonly wtCommit: string | null | undefined
  readonly landedRebasedCommit?: string | null
  readonly at: string
}): LocalDeliveryRecord {
  const baseCommit = input.baseCommit?.trim() ? input.baseCommit.trim() : null
  const wtCommit = input.wtCommit?.trim() ? input.wtCommit.trim() : null
  const effectiveCommit = input.landedRebasedCommit?.trim() ? input.landedRebasedCommit.trim() : wtCommit
  const hasNewCommit = Boolean(effectiveCommit && (!baseCommit || effectiveCommit !== baseCommit))
  const merged = Boolean(input.fastForwardedLocal && hasNewCommit)
  return {
    merged,
    noNewCommit: !hasNewCommit,
    branchName: input.branchName,
    baseCommit,
    commit: effectiveCommit ?? null,
    at: input.at,
  }
}

export function extractForgeResultFromEvidence(evidence: unknown): ForgeResultSnapshot | null {
  if (!Array.isArray(evidence)) return null
  for (const item of evidence) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.pushed === 'boolean' && typeof rec.prCreated === 'boolean') {
      return {
        pushed: rec.pushed,
        prCreated: rec.prCreated,
        ...(typeof rec.prNumber === 'number' ? { prNumber: rec.prNumber } : {}),
        ...(typeof rec.merged === 'boolean' ? { merged: rec.merged } : {}),
      }
    }
  }
  return null
}

export function extractWorkspaceInspectionFromEvidence(evidence: unknown): WorkspaceInspectionSnapshot | null {
  if (!Array.isArray(evidence)) return null
  for (const item of evidence) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (rec.kind !== 'workspace_inspection') continue
    return {
      commit: typeof rec.commit === 'string' && rec.commit.trim() ? rec.commit.trim() : null,
      baseCommit: typeof rec.baseCommit === 'string' && rec.baseCommit.trim() ? rec.baseCommit.trim() : null,
    }
  }
  return null
}

export function isCompletedDeliverySatisfied(status: string, stage: DeliveryStage): boolean {
  return status === 'completed' && stage === 'delivered'
}

export function describeIncompleteDeliveryReason(stage: DeliveryStage): string {
  if (stage === 'committed_unmerged') return '已提交到隔离分支但尚未合入目标分支'
  return '缺少有效的交付证据确认'
}

/** 已完成工单的通知标题：只由交付阶段决定。 */
export function describeCompletedDeliveryHeadline(stage: DeliveryStage): string {
  if (stage === 'committed_unmerged') return 'Super Agent 工作已提交待合入'
  if (stage === 'delivery_unconfirmed') return 'Super Agent 工作交付待核实'
  return 'Super Agent 工作已完成'
}

/** 写入完工回执的本地交付说明：是否标注“尚未合入”只看交付记录，不看文字。 */
export function formatLocalDeliveryNote(line: string, record: LocalDeliveryRecord | null | undefined, branchName: string): string {
  if (!line) return ''
  const unmerged = Boolean(record && record.merged === false && !record.noNewCommit)
  return unmerged
    ? `> ⚠️ **待手动合入**：已提交到隔离分支 \`${branchName}\`，尚未合入主工作区：${line}`
    : `> **交付状态**：${line}`
}

export function deriveCompletedDeliveryStage(input: CompletedDeliveryStageInput): DeliveryStage {
  const hasReportId = typeof input.latestReportId === 'string' && input.latestReportId.trim().length > 0
  if (!hasReportId || input.reportAccepted !== true) return 'delivery_unconfirmed'

  if (input.accessMode !== 'write') return 'delivered'

  if (input.gitDeliveryMode !== 'local_only') {
    const forge = input.forgeResult
    if (!forge) return 'delivery_unconfirmed'
    if (input.gitDeliveryMode === 'auto_merge_authorized') {
      if (forge.pushed === true && forge.prCreated === true && forge.merged === true) return 'delivered'
      if (forge.pushed === true && forge.prCreated === true) return 'committed_unmerged'
      return 'delivery_unconfirmed'
    }
    return forge.pushed === true && forge.prCreated === true && typeof forge.prNumber === 'number' && forge.prNumber > 0
      ? 'delivered'
      : 'delivery_unconfirmed'
  }

  if (!input.isolateWorktree && !input.hasWorktree) return 'delivered'

  if (input.localDelivery) {
    const base = input.localDelivery.baseCommit ?? input.worktreeBaseCommit ?? null
    const commit = typeof input.localDelivery.commit === 'string' && input.localDelivery.commit.trim()
      ? input.localDelivery.commit.trim()
      : null
    if (input.localDelivery.noNewCommit === true || !commit || (base && commit === base)) {
      return 'delivery_unconfirmed'
    }
    if (input.localDelivery.merged === true || input.isAncestorInMain?.(commit)) return 'delivered'
    return input.localDelivery.merged === false ? 'committed_unmerged' : 'delivery_unconfirmed'
  }

  // 缺少交付记录（早于 local_delivery 的旧工单）：只认工作区检查与 Git 祖先关系，不读回执文字。
  const insp = input.workspaceInspection
  const inspBase = insp?.baseCommit ?? input.worktreeBaseCommit ?? null
  if (!insp?.commit || (inspBase && insp.commit === inspBase)) return 'delivery_unconfirmed'
  return input.isAncestorInMain?.(insp.commit) ? 'delivered' : 'delivery_unconfirmed'
}
