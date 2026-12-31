/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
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

const PATH_STOP_CHARS = `\\s"'\\\`()（）,，;；:：。、\\u4e00-\\u9fff`
const RELATIVE_SLASH_PATH_RE = new RegExp(`(?<![\\w./-])(\\.{0,2}(?:\\/[^${PATH_STOP_CHARS}]+)+)`, 'g')
const DIRECTIVE_PATH_RE = new RegExp(
  `(?:在目录|目标目录(?:为|是)?|目录|仓库|工作区|workspace|workdir)\\s*[:：=]?\\s*[\`"'「]?([^${PATH_STOP_CHARS}「」]+)`,
  'gi',
)

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/g, '')
}

function extractPathCandidates(text: string, prefixes: readonly string[]): string[] {
  const candidates: string[] = []
  for (const prefix of prefixes) {
    const cleanPrefix = trimTrailingSlashes(prefix)
    if (!cleanPrefix) continue
    const absRe = new RegExp(`(${escapeRegExp(cleanPrefix)}\\/[^${PATH_STOP_CHARS}]*)`, 'g')
    for (const match of text.matchAll(absRe)) {
      const hit = trimTrailingSlashes(match[1] ?? '')
      if (hit) candidates.push(hit)
    }
  }
  for (const match of text.matchAll(RELATIVE_SLASH_PATH_RE)) {
    const raw = trimTrailingSlashes(match[1] ?? '')
    if (!raw || raw.startsWith('/')) continue
    candidates.push(raw)
  }
  for (const match of text.matchAll(DIRECTIVE_PATH_RE)) {
    const raw = trimTrailingSlashes(match[1] ?? '')
    if (raw) candidates.push(raw)
  }
  return [...new Set(candidates)]
}

function resolveExplicitNestedGitRepoFromSingleText(
  canonicalBound: string,
  rawBound: string,
  text: string,
  inspectWorkspace: WorkspaceProbe,
): NestedGitRepoInspection {
  const prefixes = [...new Set([canonicalBound, rawBound])]
  const candidates = extractPathCandidates(text, prefixes)
  if (candidates.length === 0) return { allowed: false }

  const matchedRepos = new Map<string, NestedGitRepoInspection>()
  let hasParentRepoPath = false
  for (const candidate of candidates) {
    const abs = isAbsolute(candidate) ? resolvePath(candidate) : resolvePath(canonicalBound, candidate)
    let canonicalAbs: string
    try {
      if (!existsSync(abs)) continue
      canonicalAbs = canonicalizePath(abs, 'candidatePath')
    } catch {
      continue
    }
    let dirCand: string
    try {
      const stat = statSync(canonicalAbs)
      if (stat.isFile()) dirCand = dirname(canonicalAbs)
      else if (stat.isDirectory()) dirCand = canonicalAbs
      else continue
    } catch {
      continue
    }
    const inspected = inspectNestedIndependentGitRepo(canonicalBound, dirCand, inspectWorkspace)
    if (inspected.allowed && inspected.repoCommonDir && inspected.topLevelDir) {
      matchedRepos.set(inspected.repoCommonDir, { ...inspected, canonicalTarget: inspected.topLevelDir })
      continue
    }
    if (isPathStrictlyInsideDir(canonicalAbs, canonicalBound)) {
      hasParentRepoPath = true
    }
  }
  if (hasParentRepoPath || matchedRepos.size !== 1) return { allowed: false }
  return [...matchedRepos.values()][0]!
}

/**
 * 从指令文本数组中 Fail-Closed 地提取唯一被全部条目共同明确指定的嵌套独立 Git 仓库。
 * 任一条目为空、未指向嵌套独立仓、包含父仓内部路径或与其他条目指向不同仓库时，均拒绝自动切换。
 */
export function resolveExplicitNestedGitRepoFromTexts(
  boundWorkspace: string,
  texts: readonly (string | null | undefined)[],
  inspectWorkspace: WorkspaceProbe = inspectGitWorkspaceSync,
): NestedGitRepoInspection {
  const rawBound = boundWorkspace.trim()
  if (!rawBound || isNoWorkspace(rawBound) || texts.length === 0) return { allowed: false }
  let canonicalBound: string
  try {
    canonicalBound = canonicalizePath(rawBound, 'boundWorkspace')
  } catch {
    return { allowed: false }
  }
  let agreed: NestedGitRepoInspection | null = null
  for (const item of texts) {
    if (typeof item !== 'string' || !item.trim()) return { allowed: false }
    const inspected = resolveExplicitNestedGitRepoFromSingleText(canonicalBound, rawBound, item, inspectWorkspace)
    if (!inspected.allowed || !inspected.repoCommonDir) return { allowed: false }
    if (!agreed) {
      agreed = inspected
    } else if (agreed.repoCommonDir !== inspected.repoCommonDir) {
      return { allowed: false }
    }
  }
  return agreed ?? { allowed: false }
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
