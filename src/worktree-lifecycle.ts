/** @author Pjh */
import { existsSync } from 'node:fs'
import type { TicketStatus } from './contracts.ts'
import type { Store, TicketIndexRow } from './store.ts'
import type { AllocatedWorktree, WorkspaceManager, WorktreeCleanupResult } from './workspace-manager.ts'

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])

export type GitResult = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly message: string }

export interface LocalWorktreeLandingResult {
  readonly merged: boolean
  readonly rebased?: boolean
  readonly conflict?: boolean
  readonly branchName: string
  readonly commit?: string
  readonly mainBranch?: string
  readonly reason: string
  readonly hintCommand?: string
}

export function isCanarySessionOrWorkspace(clientSessionId: string, workspaceDir: string): boolean {
  return /^canary-/i.test(clientSessionId.trim()) || workspaceDir.includes('/sa-canary-')
}

export function landLocalOnlyWorktree(input: {
  readonly manager: WorkspaceManager
  readonly mainWorkspaceDir: string
  readonly tree: AllocatedWorktree
  readonly runGit: (args: readonly string[], cwd?: string) => GitResult
}): LocalWorktreeLandingResult {
  const { manager, mainWorkspaceDir, tree, runGit } = input
  const commit = manager.currentCommit(tree.worktreePath)
  if (!commit) return { merged: false, branchName: tree.branchName, reason: '独立工作树缺少有效提交' }
  if (commit === tree.baseCommit) return { merged: false, branchName: tree.branchName, commit, reason: '独立工作树未产生新提交' }
  const wtStatus = manager.inspectWorktreeStatus(tree.worktreePath)
  if (wtStatus.dirty) {
    return {
      merged: false,
      branchName: tree.branchName,
      commit,
      reason: '独立工作树存在未提交改动，已保留分支等待处理',
      hintCommand: `git -C ${mainWorkspaceDir} merge ${tree.branchName}`,
    }
  }
  const mainInsp = manager.inspectWorkspace(mainWorkspaceDir)
  if (!mainInsp.isGitRepo) {
    return {
      merged: false,
      branchName: tree.branchName,
      commit,
      reason: '主工作区不是有效 Git 仓库，已保留独立分支',
      hintCommand: `git merge ${tree.branchName}`,
    }
  }
  const mainStatus = manager.inspectWorktreeStatus(mainWorkspaceDir)
  if (mainStatus.dirty) {
    return {
      merged: false,
      branchName: tree.branchName,
      commit,
      reason: '主工作区存在未提交改动，未自动合入',
      hintCommand: `git merge ${tree.branchName}`,
    }
  }
  const branchRes = runGit(['-C', mainWorkspaceDir, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
  const mainBranch = branchRes.ok ? branchRes.stdout.trim() : ''
  if (!mainBranch) {
    return {
      merged: false,
      branchName: tree.branchName,
      commit,
      reason: '主工作区处于游离 HEAD 状态，未自动合入',
      hintCommand: `git merge ${tree.branchName}`,
    }
  }
  const mainHead = manager.currentCommit(mainWorkspaceDir)
  if (!mainHead) {
    return {
      merged: false,
      branchName: tree.branchName,
      commit,
      mainBranch,
      reason: `主工作区分支 \`${mainBranch}\` 缺少有效提交`,
      hintCommand: `git merge ${tree.branchName}`,
    }
  }
  if (manager.isAncestorCommit(mainWorkspaceDir, mainHead, commit)) {
    const mergeRes = runGit(['-C', mainWorkspaceDir, 'merge', '--ff-only', commit])
    if (!mergeRes.ok) {
      return {
        merged: false,
        branchName: tree.branchName,
        commit,
        mainBranch,
        reason: `快进合入 \`${mainBranch}\` 失败: ${mergeRes.message}`,
        hintCommand: `git merge ${tree.branchName}`,
      }
    }
    return {
      merged: true,
      rebased: false,
      branchName: tree.branchName,
      commit,
      mainBranch,
      reason: `已快进合入主工作区分支 \`${mainBranch}\` (\`${commit.slice(0, 12)}\`)`,
    }
  }
  if (tree.baseCommit && manager.isAncestorCommit(mainWorkspaceDir, tree.baseCommit, mainHead)) {
    const rebaseRes = runGit([
      '-C',
      tree.worktreePath,
      '-c',
      'user.name=Super Agent',
      '-c',
      'user.email=super-agent@localhost',
      'rebase',
      mainHead,
    ])
    if (!rebaseRes.ok) {
      runGit(['-C', tree.worktreePath, 'rebase', '--abort'])
      return {
        merged: false,
        conflict: true,
        branchName: tree.branchName,
        commit,
        mainBranch,
        reason: `主工作区分支 \`${mainBranch}\` 已推进且自动变基存在冲突，已保留分支等待手动合入`,
        hintCommand: `git merge ${tree.branchName}`,
      }
    }
    const rebasedCommit = manager.currentCommit(tree.worktreePath)
    if (!rebasedCommit) {
      return {
        merged: false,
        branchName: tree.branchName,
        commit,
        mainBranch,
        reason: `自动变基后未能读取有效提交，已保留分支 \`${tree.branchName}\``,
        hintCommand: `git merge ${tree.branchName}`,
      }
    }
    const mergeRes = runGit(['-C', mainWorkspaceDir, 'merge', '--ff-only', rebasedCommit])
    if (!mergeRes.ok) {
      return {
        merged: false,
        branchName: tree.branchName,
        commit: rebasedCommit,
        mainBranch,
        reason: `变基后快进合入 \`${mainBranch}\` 失败: ${mergeRes.message}`,
        hintCommand: `git merge ${tree.branchName}`,
      }
    }
    return {
      merged: true,
      rebased: true,
      branchName: tree.branchName,
      commit: rebasedCommit,
      mainBranch,
      reason: `已自动变基并快进合入主工作区分支 \`${mainBranch}\` (\`${rebasedCommit.slice(0, 12)}\`)`,
    }
  }
  return {
    merged: false,
    branchName: tree.branchName,
    commit,
    mainBranch,
    reason: `主工作区分支 \`${mainBranch}\` 基线已分叉，无法自动快进合入`,
    hintCommand: `git merge ${tree.branchName}`,
  }
}

export function reclaimCancelledTicketWorktree(input: {
  readonly store: Store
  readonly manager: WorkspaceManager
  readonly row: TicketIndexRow
  readonly hasActiveHandle: boolean
  readonly isSameOrSubpath: (a: string, b: string) => boolean
  readonly nowIso: string
}): void {
  const { store, manager, row, hasActiveHandle, isSameOrSubpath, nowIso } = input
  if (row.status !== 'cancelled' || hasActiveHandle) return
  const leases = store.listLeases()
  if (leases.some(lease => lease.ticketId === row.id)) return
  const tree = store.getDoc<AllocatedWorktree>('worktree', row.id)
  if (!tree) return
  if (leases.some(lease => isSameOrSubpath(lease.workspaceDir, tree.worktreePath))) {
    store.saveDoc('worktree_cleanup', row.id, {
      removed: false,
      preserved: true,
      dirty: false,
      reason: 'worktree 仍被其他活动租约占用，已保留现场',
      worktreePath: tree.worktreePath,
      repoCommonDir: tree.repoCommonDir,
      at: nowIso,
    })
    return
  }
  const occupiedByOtherTicket = store.listTicketIndices().some(other => {
    if (other.id === row.id || TERMINAL_STATUSES.has(other.status)) return false
    if (isSameOrSubpath(other.workspaceDir, tree.worktreePath)) return true
    const otherTree = store.getDoc<AllocatedWorktree>('worktree', other.id)
    return Boolean(otherTree && isSameOrSubpath(otherTree.worktreePath, tree.worktreePath))
  })
  if (occupiedByOtherTicket) {
    store.saveDoc('worktree_cleanup', row.id, {
      removed: false,
      preserved: true,
      dirty: false,
      reason: 'worktree 仍被其他非终态工单引用，已保留现场',
      worktreePath: tree.worktreePath,
      repoCommonDir: tree.repoCommonDir,
      at: nowIso,
    })
    return
  }
  let result: WorktreeCleanupResult
  try {
    result = manager.reclaimCancelledWorktree({
      tree,
      ticketId: row.id,
      repoCommonDir: row.repoCommonDir,
      maxGeneration: row.activeGeneration,
    })
  } catch (error) {
    result = {
      removed: false,
      preserved: true,
      dirty: false,
      reason: `自动回收 worktree 异常，已保留现场: ${error instanceof Error ? error.message : String(error)}`,
      worktreePath: tree.worktreePath,
      repoCommonDir: tree.repoCommonDir,
    }
  }
  store.atomic(() => {
    store.saveDoc('worktree_cleanup', row.id, { ...result, at: nowIso })
    if (result.removed) store.deleteDoc('worktree', row.id)
  })
}

export function reclaimMergedTicketWorktree(input: {
  readonly store: Store
  readonly manager: WorkspaceManager
  readonly row: TicketIndexRow
  readonly tree: AllocatedWorktree
  readonly nowIso: string
  readonly isSameOrSubpath?: (a: string, b: string) => boolean
}): WorktreeCleanupResult | null {
  const { store, manager, row, tree, nowIso } = input
  if (row.status !== 'completed') return null
  if (!existsSync(tree.worktreePath)) {
    store.deleteDoc('worktree', row.id)
    return null
  }
  const sameOrSub = input.isSameOrSubpath ?? ((a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`))
  const leases = store.listLeases()
  if (leases.some(lease => lease.ticketId === row.id || sameOrSub(lease.workspaceDir, tree.worktreePath))) return null
  const referencedByActive = store.listTicketIndices().some(other => {
    if (other.id === row.id || TERMINAL_STATUSES.has(other.status)) return false
    if (sameOrSub(other.workspaceDir, tree.worktreePath)) return true
    const otherTree = store.getDoc<AllocatedWorktree>('worktree', other.id)
    return Boolean(otherTree && sameOrSub(otherTree.worktreePath, tree.worktreePath))
  })
  if (referencedByActive) return null
  if (manager.inspectWorktreeStatus(tree.worktreePath).dirty) return null
  const wtCommit = manager.currentCommit(tree.worktreePath)
  const mainHead = manager.currentCommit(row.workspaceDir)
  if (!wtCommit || !mainHead || !manager.isAncestorCommit(row.workspaceDir, wtCommit, mainHead)) {
    return null
  }
  let result: WorktreeCleanupResult
  try {
    result = manager.cleanupWorktree(tree.worktreePath, {
      outcome: 'completed',
      branchName: tree.branchName,
      deleteBranch: true,
    })
  } catch (error) {
    result = {
      removed: false,
      preserved: true,
      dirty: false,
      reason: `回收已合入 worktree 异常，已保留现场: ${error instanceof Error ? error.message : String(error)}`,
      worktreePath: tree.worktreePath,
      repoCommonDir: tree.repoCommonDir,
    }
  }
  if (result.removed) {
    store.atomic(() => {
      store.saveDoc('worktree_cleanup', row.id, { ...result, at: nowIso })
      store.deleteDoc('worktree', row.id)
    })
  }
  return result
}

export function pruneExpiredCompletedWorktrees(input: {
  readonly store: Store
  readonly manager: WorkspaceManager
  readonly retentionMs: number
  readonly nowMs: number
  readonly nowIso: string
}): { readonly reclaimed: readonly string[] } {
  const { store, manager, retentionMs, nowMs, nowIso } = input
  const reclaimed: string[] = []
  for (const row of store.listTicketIndices({ status: 'completed' })) {
    const tree = store.getDoc<AllocatedWorktree>('worktree', row.id)
    if (!tree) continue
    const isCanary = isCanarySessionOrWorkspace(row.clientSessionId, row.workspaceDir)
    const updatedMs = Date.parse(row.updatedAt)
    const isExpired = retentionMs >= 0 && Number.isFinite(updatedMs) && (nowMs - updatedMs >= retentionMs)
    if (!isCanary && !isExpired) continue
    const res = reclaimMergedTicketWorktree({ store, manager, row, tree, nowIso })
    if (res?.removed) reclaimed.push(row.id)
  }
  return { reclaimed }
}
