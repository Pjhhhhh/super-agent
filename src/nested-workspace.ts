/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { isNoWorkspace } from './contracts.ts'
import { canonicalizePath, isPathStrictlyInsideDir } from './path-isolation.ts'
import type { Store, TicketIndexRow } from './store.ts'
import { getTicketMeta } from './subtasks.ts'
import type { WorkspaceInspection } from './workspace-manager.ts'

export interface NestedGitRepoInspection {
  readonly allowed: boolean
  readonly canonicalBound?: string
  readonly canonicalTarget?: string
  readonly topLevelDir?: string
  readonly repoCommonDir?: string
}

type WorkspaceProbe = (dir: string) => Pick<WorkspaceInspection, 'isGitRepo' | 'repoCommonDir' | 'topLevelDir'>

function inspectGitWorkspaceSync(dir: string): Pick<WorkspaceInspection, 'isGitRepo' | 'repoCommonDir' | 'topLevelDir'> {
  try {
    const out = execFileSync(
      'git',
      ['-C', dir, 'rev-parse', '--git-common-dir', '--git-dir', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 },
    )
    const lines = out.split('\n').map(line => line.trim()).filter(Boolean)
    if (lines.length < 3) return { isGitRepo: false, repoCommonDir: dir }
    return {
      isGitRepo: true,
      repoCommonDir: canonicalizePath(resolvePath(dir, lines[0]!)),
      topLevelDir: canonicalizePath(resolvePath(dir, lines[2]!)),
    }
  } catch {
    return { isGitRepo: false, repoCommonDir: dir }
  }
}

export function inspectNestedIndependentGitRepo(
  boundWorkspace: string,
  targetWorkspace: string,
  inspectWorkspace: WorkspaceProbe = inspectGitWorkspaceSync,
): NestedGitRepoInspection {
  const rawBound = boundWorkspace.trim()
  const rawTarget = targetWorkspace.trim()
  if (!rawBound || !rawTarget || isNoWorkspace(rawBound) || isNoWorkspace(rawTarget)) {
    return { allowed: false }
  }
  let canonicalBound: string
  let canonicalTarget: string
  try {
    canonicalBound = canonicalizePath(rawBound, 'boundWorkspace')
    const resolvedTarget = isAbsolute(rawTarget) ? rawTarget : resolvePath(canonicalBound, rawTarget)
    canonicalTarget = canonicalizePath(resolvedTarget, 'targetWorkspace')
    if (!existsSync(canonicalTarget) || !statSync(canonicalTarget).isDirectory()) {
      return { allowed: false }
    }
  } catch {
    return { allowed: false }
  }
  if (!isPathStrictlyInsideDir(canonicalTarget, canonicalBound)) {
    return { allowed: false }
  }
  const targetInfo = inspectWorkspace(canonicalTarget)
  if (
    targetInfo.isGitRepo !== true
    || typeof targetInfo.topLevelDir !== 'string'
    || typeof targetInfo.repoCommonDir !== 'string'
  ) {
    return { allowed: false }
  }
  let targetTop: string
  let targetCommon: string
  try {
    targetTop = canonicalizePath(targetInfo.topLevelDir, 'topLevelDir')
    targetCommon = canonicalizePath(targetInfo.repoCommonDir, 'repoCommonDir')
  } catch {
    return { allowed: false }
  }
  if (!isPathStrictlyInsideDir(targetTop, canonicalBound) || !isPathStrictlyInsideDir(targetCommon, canonicalBound)) {
    return { allowed: false }
  }
  const boundInfo = inspectWorkspace(canonicalBound)
  if (boundInfo.isGitRepo) {
    try {
      if (canonicalizePath(boundInfo.repoCommonDir, 'boundRepoCommonDir') === targetCommon) {
        return { allowed: false }
      }
    } catch {
      return { allowed: false }
    }
  }
  return {
    allowed: true,
    canonicalBound,
    canonicalTarget,
    topLevelDir: targetTop,
    repoCommonDir: targetCommon,
  }
}

export function getTicketOriginWorkspace(store: Store, ticketId: string): string | null {
  return getTicketMeta(store, ticketId).originWorkspace ?? null
}

export function getTicketChannelWorkspace(store: Store, row: Pick<TicketIndexRow, 'id' | 'workspaceDir'>): string {
  return getTicketOriginWorkspace(store, row.id) ?? row.workspaceDir
}

export function ticketMatchesWorkspaceScope(
  store: Store,
  row: Pick<TicketIndexRow, 'id' | 'workspaceDir'>,
  normalizedScope: string,
): boolean {
  return row.workspaceDir === normalizedScope || getTicketOriginWorkspace(store, row.id) === normalizedScope
}
