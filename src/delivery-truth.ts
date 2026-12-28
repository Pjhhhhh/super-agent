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
  readonly reportSummary?: string | null
  readonly ticketSummary?: string | null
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

const ZERO_COMMIT_RE = /独立工作树未产生新提交|独立工作树缺少有效提交/
const UNMERGED_NOTE_RE = /未自动合入|尚未合入主工作区|已保留分支|已保留独立分支|无法自动快进合入|快进合入[^\n]*失败/
const SYSTEM_MERGED_NOTE_RE = /(?:^|\n)>\s*已(自动变基并)?快进合入主工作区分支\s+\S+\s+\(([0-9a-f]{7,40})\)/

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
    if (input.localDelivery.merged === true) return 'delivered'
    if (input.localDelivery.merged === false) return 'committed_unmerged'
    return input.isAncestorInMain?.(commit) ? 'delivered' : 'delivery_unconfirmed'
  }

  const combinedText = `${input.reportSummary ?? ''}\n${input.ticketSummary ?? ''}`
  if (ZERO_COMMIT_RE.test(combinedText)) return 'delivery_unconfirmed'
  const insp = input.workspaceInspection
  const inspBase = insp?.baseCommit ?? input.worktreeBaseCommit ?? null
  if (!insp?.commit || (inspBase && insp.commit === inspBase)) return 'delivery_unconfirmed'
  if (UNMERGED_NOTE_RE.test(combinedText)) return 'committed_unmerged'
  if (input.isAncestorInMain?.(insp.commit)) return 'delivered'
  const mergedMatch = SYSTEM_MERGED_NOTE_RE.exec(input.reportSummary ?? '')
  if (mergedMatch && (mergedMatch[1] ? mergedMatch[2]!.length >= 7 : insp.commit.startsWith(mergedMatch[2]!))) {
    return 'delivered'
  }
  return 'delivery_unconfirmed'
}
