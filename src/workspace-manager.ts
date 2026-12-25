/** @author Pjh */
import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import {
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  type AccessMode,
  type HostRoutingSettings,
  type LandingGateCheck,
  type LandingGateContext,
  type LandingGateResult,
  type LeaseRecord,
  type NoWorkspaceScope,
  type TicketStatus,
} from './contracts.ts'
import { resolvePaths, type SuperAgentPaths } from './paths.ts'
import { isPathStrictlyInsideDir } from './workspace-guard.ts'

const execFileAsync = promisify(execFileCb)

export { NO_WORKSPACE_SCOPE, isNoWorkspace, type NoWorkspaceScope }

export type SemanticBranchType = 'feat' | 'fix' | 'docs' | 'refactor' | 'chore' | 'test'

const SEMANTIC_BRANCH_PREFIX_RE = /^(feat|fix|docs|refactor|chore|test)\/[a-z0-9][a-z0-9._/-]*$/i
const INACTIVE_TICKET_STATUSES = new Set<TicketStatus>(['completed', 'failed', 'cancelled', 'paused'])
const CONFLICT_PORCELAIN_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

export interface WorkspaceInspection {
  readonly isNoWorkspace: boolean
  readonly isGitRepo: boolean
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly gitDir?: string
  readonly isLinkedWorktree?: boolean
  readonly topLevelDir?: string
}

export interface LeaseMirrorSnapshot {
  readonly schemaVersion: 1
  readonly readOnlyMirror: true
  readonly authority: 'sqlite:sa_lease'
  readonly repoCommonDir: string
  readonly workspaceDir: string
  readonly isGitRepo: boolean
  readonly updatedAt: string
  readonly leases: readonly LeaseRecord[]
}

export interface ActiveTicketRef {
  readonly id: string
  readonly repoCommonDir: string
  readonly accessMode: AccessMode
  readonly status?: TicketStatus
}

export interface ShouldIsolateWorktreeInput {
  readonly workspaceDir: string
  readonly accessMode: AccessMode
  readonly isolateWorktree?: boolean
  readonly ticketId?: string
  readonly activeWriteTicketsOnRepo?: number
  readonly activeTickets?: readonly ActiveTicketRef[]
}

export interface AllocateWorktreeOptions {
  readonly ticketId: string
  readonly generation: number
  readonly title?: string
  readonly branchName?: string
  readonly branchType?: SemanticBranchType
  readonly slug?: string
  readonly baseRef?: string
}

export interface PrepareWriteRequest {
  workspaceDir: string
  ticketId: string
  generation: number
  title?: string
  isolate?: boolean
  isolateMode?: 'auto' | 'always' | 'never'
  requireCleanBase?: boolean
  existing?: AllocatedWorktree
  otherOccupations?: {workspaceDir:string, repoCommonDir:string, accessMode?: AccessMode}[]
  otherWrites?: {workspaceDir:string, repoCommonDir:string}[]
}

export interface AllocatedWorktree {
  readonly repoCommonDir: string
  readonly worktreePath: string
  readonly branchName: string
  readonly baseRef: string
  readonly baseCommit?: string
  readonly ticketId: string
  readonly generation: number
}

export type WorktreeCleanupOutcome = 'completed' | 'cancelled' | 'needs_reconcile' | 'failed'

export interface CleanupWorktreeOptions {
  readonly outcome?: WorktreeCleanupOutcome
  readonly deleteBranch?: boolean
  readonly branchName?: string
}

export interface ReclaimCancelledWorktreeInput {
  readonly tree: AllocatedWorktree
  readonly ticketId: string
  readonly repoCommonDir: string
  readonly expectedGeneration?: number
  readonly maxGeneration?: number
}

export interface WorktreeCleanupResult {
  readonly removed: boolean
  readonly preserved: boolean
  readonly dirty: boolean
  readonly reason: string
  readonly worktreePath: string
  readonly repoCommonDir?: string
  readonly branchDeleted?: boolean
  readonly branchDeleteError?: string
}

export interface WorkspaceManagerOptions {
  readonly paths?: SuperAgentPaths
  readonly gitBin?: string
  readonly clock?: () => string
  readonly gitTimeoutMs?: number
}

export interface CommandRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface WorkspaceLandingGateOptions {
  readonly workspaceManager?: WorkspaceManager
  readonly requireCleanWorktree?: boolean
  readonly verifyCommands?: readonly (readonly string[])[]
  readonly verification?: HostRoutingSettings['verification']
  readonly originalWorkspaceDir?: string | undefined
  readonly commandTimeoutMs?: number
  readonly runCommand?: (command: readonly string[], cwd: string, timeoutMs: number) => Promise<CommandRunResult>
}

function normalizeExistingOrResolved(targetPath: string): string {
  const trimmed = targetPath.trim()
  if (!trimmed) throw new Error('工作目录不能为空')
  const abs = resolve(trimmed)
  try {
    return realpathSync(abs)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const trailing: string[] = []
  let cursor = abs
  while (true) {
    const parent = dirname(cursor)
    if (parent === cursor) return abs
    trailing.unshift(basename(cursor))
    cursor = parent
    try {
      return join(realpathSync(cursor), ...trailing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sanitizeSegment(raw: string, field: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed === '.') {
    throw new Error(`${field} 包含非法路径字符: ${raw}`)
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new Error(`${field} 格式无效: ${raw}`)
  }
  return trimmed
}

function sanitizeBranchSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  if (!slug) throw new Error(`分支标识无效: ${raw}`)
  return slug
}

function validateBranchName(branchName: string): string {
  const trimmed = branchName.trim()
  if (
    !SEMANTIC_BRANCH_PREFIX_RE.test(trimmed)
    || trimmed.includes('..')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.lock')
    || trimmed.includes('//')
  ) {
    throw new Error(`语义分支名无效（须符合 feat|fix|docs|refactor|chore|test/<slug>）: ${branchName}`)
  }
  return trimmed
}

function atomicWriteJson(targetPath: string, payload: unknown): void {
  const parentDir = dirname(targetPath)
  mkdirSync(parentDir, { recursive: true })
  const tempPath = join(parentDir, `.sa-tmp-${process.pid}-${randomUUID()}.json`)
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

function extractStderrText(stderr: Buffer | string | undefined): string {
  if (typeof stderr === 'string') return stderr.trim()
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8').trim()
  return ''
}

function parsePorcelainStatus(stdout: string): { readonly dirty: boolean; readonly files: readonly string[]; readonly conflicts: readonly string[] } {
  const lines = stdout.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.length > 0)
  const conflicts = lines.filter(line => CONFLICT_PORCELAIN_CODES.has(line.slice(0, 2)))
  return { dirty: lines.length > 0, files: lines, conflicts }
}

function parsePorcelainPath(line: string): { readonly code: string; readonly path: string } {
  const code = line.slice(0, 2)
  let path = line.slice(3).trim()
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
  return { code, path: path.replace(/\/+$/, '') }
}

function isManagedWorktreeNodeModulesSymlink(workspaceDir: string, mainTopLevelDir?: string): boolean {
  const nmPath = join(workspaceDir, 'node_modules')
  try {
    if (!lstatSync(nmPath).isSymbolicLink()) return false
    let mainDir = mainTopLevelDir
    if (!mainDir) {
      const lines = execFileSync('git', ['-C', workspaceDir, 'rev-parse', '--git-common-dir', '--git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 }).split('\n').map(l => l.trim()).filter(Boolean)
      if (lines.length < 2) return false
      const commonDir = normalizeExistingOrResolved(resolve(workspaceDir, lines[0]!))
      const gitDir = normalizeExistingOrResolved(resolve(workspaceDir, lines[1]!))
      if (gitDir === commonDir || basename(commonDir) !== '.git') return false
      mainDir = dirname(commonDir)
    }
    return realpathSync(nmPath) === realpathSync(join(mainDir, 'node_modules'))
  } catch {
    return false
  }
}

function filterManagedPorcelainFiles(workspaceDir: string, files: readonly string[], mainTopLevelDir?: string): string[] {
  const withoutDsStore = files.filter(line => {
    const parsed = parsePorcelainPath(line)
    return !((parsed.code === '??' || parsed.code === '!!') && basename(parsed.path) === '.DS_Store')
  })
  if (!withoutDsStore.some(f => parsePorcelainPath(f).path === 'node_modules')) return withoutDsStore
  if (!isManagedWorktreeNodeModulesSymlink(workspaceDir, mainTopLevelDir)) return withoutDsStore
  return withoutDsStore.filter(line => {
    const parsed = parsePorcelainPath(line)
    return !((parsed.code === '??' || parsed.code === '!!') && parsed.path === 'node_modules')
  })
}

export function countUserDirtyWorktreeFiles(workspaceDir: string): number {
  if (!workspaceDir || isNoWorkspace(workspaceDir) || !existsSync(workspaceDir)) return 0
  try {
    const out = execFileSync('git', ['-C', workspaceDir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000 })
    return filterManagedPorcelainFiles(workspaceDir, parsePorcelainStatus(out).files).length
  } catch {
    return 0
  }
}

export class WorkspaceManager {
  readonly paths: SuperAgentPaths
  private readonly gitBin: string
  private readonly now: () => string
  private readonly gitTimeoutMs: number

  constructor(options: WorkspaceManagerOptions = {}) {
    const resolvedPaths = options.paths ?? resolvePaths()
    if (!options.paths && process.env.SA_ISOLATED_TEST === '1') {
      const officialDefault = normalizeExistingOrResolved(join(homedir(), '.local', 'state', 'super-agent'))
      if (normalizeExistingOrResolved(resolvedPaths.homeDir) === officialDefault) {
        throw new Error('隔离测试环境禁止无参构造指向正式目录的 WorkspaceManager')
      }
    }
    this.paths = resolvedPaths
    this.gitBin = options.gitBin ?? 'git'
    this.now = options.clock ?? (() => new Date().toISOString())
    this.gitTimeoutMs = options.gitTimeoutMs ?? 30_000
  }

  prepareWrite(request: PrepareWriteRequest): Promise<{
    workspaceDir:string, repoCommonDir:string, tree?:AllocatedWorktree
  }> {
    return new Promise((resolve, reject) => {
      const options = {paths:this.paths, gitBin:this.gitBin, gitTimeoutMs:this.gitTimeoutMs}
      const worker = new Worker(new URL('./prepare-worktree.ts', import.meta.url), {
        workerData:{request, options}, execArgv:[],
      })
      worker.once('error', reject)
      worker.once('message', resolve)
      worker.once('exit', code => reject(new Error('工作树准备未返回结果，退出码 ' + code)))
    })
  }

  private execGit(args: readonly string[], cwd?: string): string {
    return execFileSync(this.gitBin, [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: this.gitTimeoutMs,
    })
  }

  private tryExecGit(args: readonly string[], cwd?: string): { ok: true; stdout: string } | { ok: false; message: string } {
    try {
      return { ok: true, stdout: this.execGit(args, cwd) }
    } catch (error) {
      const err = error as { stderr?: Buffer | string; message?: string }
      const stderr = extractStderrText(err.stderr)
      return { ok: false, message: stderr || err.message || 'git 命令执行失败' }
    }
  }

  private branchExists(repoDir: string, branchName: string): boolean {
    const result = this.tryExecGit(['-C', repoDir, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`])
    return result.ok
  }

  inspectWorkspace(workspaceDir: string): WorkspaceInspection {
    if (isNoWorkspace(workspaceDir)) {
      return {
        isNoWorkspace: true,
        isGitRepo: false,
        repoCommonDir: NO_WORKSPACE_SCOPE,
        workspaceDir: NO_WORKSPACE_SCOPE,
      }
    }

    const normalizedWorkspace = normalizeExistingOrResolved(workspaceDir)
    if (!existsSync(normalizedWorkspace)) {
      return {
        isNoWorkspace: false,
        isGitRepo: false,
        repoCommonDir: normalizedWorkspace,
        workspaceDir: normalizedWorkspace,
      }
    }

    const probe = this.tryExecGit(
      ['-C', normalizedWorkspace, 'rev-parse', '--git-common-dir', '--git-dir', '--show-toplevel'],
    )
    if (!probe.ok) {
      return {
        isNoWorkspace: false,
        isGitRepo: false,
        repoCommonDir: normalizedWorkspace,
        workspaceDir: normalizedWorkspace,
      }
    }

    const lines = probe.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    if (lines.length < 3) {
      return {
        isNoWorkspace: false,
        isGitRepo: false,
        repoCommonDir: normalizedWorkspace,
        workspaceDir: normalizedWorkspace,
      }
    }

    const repoCommonDir = normalizeExistingOrResolved(resolve(normalizedWorkspace, lines[0]!))
    const gitDir = normalizeExistingOrResolved(resolve(normalizedWorkspace, lines[1]!))
    const topLevelDir = normalizeExistingOrResolved(resolve(normalizedWorkspace, lines[2]!))

    return {
      isNoWorkspace: false,
      isGitRepo: true,
      repoCommonDir,
      workspaceDir: normalizedWorkspace,
      gitDir,
      isLinkedWorktree: gitDir !== repoCommonDir,
      topLevelDir,
    }
  }

  resolveLeaseMirrorPath(workspaceDir: string): string | null {
    if (isNoWorkspace(workspaceDir)) return null
    const inspection = this.inspectWorkspace(workspaceDir)
    return this.mirrorPathForInspection(inspection)
  }

  private mirrorPathForInspection(inspection: WorkspaceInspection): string | null {
    if (inspection.isNoWorkspace) return null
    if (inspection.isGitRepo) {
      return join(inspection.repoCommonDir, 'sa-lease.json')
    }
    return join(this.paths.leaseDir, `${sha256Hex(inspection.workspaceDir)}.json`)
  }

  writeLeaseMirror(workspaceDir: string, leases: readonly LeaseRecord[]): string | null {
    if (isNoWorkspace(workspaceDir)) return null
    const inspection = this.inspectWorkspace(workspaceDir)
    const mirrorPath = this.mirrorPathForInspection(inspection)
    if (!mirrorPath) return null

    const scopedLeases = leases.filter(lease => {
      if (isNoWorkspace(lease.workspaceDir) || isNoWorkspace(lease.repoCommonDir)) return false
      if (inspection.isGitRepo) {
        return lease.repoCommonDir === inspection.repoCommonDir
          || lease.workspaceDir === inspection.workspaceDir
          || (inspection.topLevelDir !== undefined
            && (lease.repoCommonDir === inspection.topLevelDir || lease.workspaceDir === inspection.topLevelDir))
      }
      return lease.workspaceDir === inspection.workspaceDir
        || lease.repoCommonDir === inspection.workspaceDir
    })

    const snapshot: LeaseMirrorSnapshot = {
      schemaVersion: 1,
      readOnlyMirror: true,
      authority: 'sqlite:sa_lease',
      repoCommonDir: inspection.repoCommonDir,
      workspaceDir: inspection.workspaceDir,
      isGitRepo: inspection.isGitRepo,
      updatedAt: this.now(),
      leases: scopedLeases,
    }
    atomicWriteJson(mirrorPath, snapshot)
    return mirrorPath
  }

  removeLeaseMirror(workspaceDir: string): boolean {
    if (isNoWorkspace(workspaceDir)) return false
    const mirrorPath = this.resolveLeaseMirrorPath(workspaceDir)
    if (!mirrorPath) return false
    try {
      unlinkSync(mirrorPath)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  shouldIsolateWorktree(input: ShouldIsolateWorktreeInput): boolean {
    if (isNoWorkspace(input.workspaceDir)) return false
    const inspection = this.inspectWorkspace(input.workspaceDir)
    if (!inspection.isGitRepo) return false
    if (input.accessMode === 'write') return true
    return input.isolateWorktree === true
  }

  allocateWorktree(workspaceDir: string, options: AllocateWorktreeOptions): AllocatedWorktree {
    if (isNoWorkspace(workspaceDir)) {
      throw new Error('无目录工单禁止分配 git worktree')
    }

    const ticketId = sanitizeSegment(options.ticketId, 'ticketId')
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw new Error(`generation 必须为正整数: ${String(options.generation)}`)
    }

    const inspection = this.inspectWorkspace(workspaceDir)
    if (!inspection.isGitRepo || !inspection.topLevelDir) {
      throw new Error(`目标目录不是 Git 仓库，无法分配 worktree: ${workspaceDir}`)
    }

    const baseRef = options.baseRef?.trim() || 'HEAD'
    const baseCheck = this.tryExecGit(['-C', inspection.topLevelDir, 'rev-parse', '--verify', `${baseRef}^{commit}`])
    if (!baseCheck.ok) {
      throw new Error(`无法解析基线提交 ${baseRef}，请确保仓库已有至少一次提交: ${baseCheck.message}`)
    }
    const baseCommit = baseCheck.stdout.trim()
    if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
      throw new Error(`解析基线提交 SHA 无效: ${baseCommit}`)
    }

    let branchName: string
    if (options.branchName !== undefined) {
      branchName = validateBranchName(options.branchName)
      if (this.branchExists(inspection.topLevelDir, branchName)) {
        throw new Error(`目标语义分支已存在: ${branchName}`)
      }
    } else {
      const branchType = options.branchType ?? 'feat'
      const shortHash = sha256Hex(`${ticketId}:g${options.generation}`).slice(0, 6)
      const titleSlug = (options.title ?? '').toLowerCase().replace(/\bt-\d+\b/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/g, '')
      const requestedSlug = options.slug ? sanitizeBranchSlug(options.slug) : (titleSlug ? `${titleSlug}-${shortHash}` : `work-${shortHash}`)
      const candidate = validateBranchName(`${branchType}/${requestedSlug}`)
      branchName = this.branchExists(inspection.topLevelDir, candidate)
        ? validateBranchName(`${branchType}/${requestedSlug}-${shortHash}`)
        : candidate
    }

    const repoHash8 = sha256Hex(inspection.repoCommonDir).slice(0, 8)
    const repoWorktreeRoot = join(this.paths.worktreeDir, repoHash8)
    mkdirSync(repoWorktreeRoot, { recursive: true, mode: 0o700 })

    const worktreeDirName = `${ticketId}-g${options.generation}`
    const targetPath = join(repoWorktreeRoot, worktreeDirName)
    if (existsSync(targetPath)) {
      throw new Error(`worktree 目录已存在: ${targetPath}`)
    }

    const addResult = this.tryExecGit([
      '-C',
      inspection.topLevelDir,
      'worktree',
      'add',
      '-b',
      branchName,
      targetPath,
      baseCommit,
    ])
    if (!addResult.ok) {
      throw new Error(`创建 git worktree 失败: ${addResult.message}`)
    }

    const normalizedWorktreePath = normalizeExistingOrResolved(targetPath)
    const srcNodeModules = join(inspection.topLevelDir, 'node_modules')
    const dstNodeModules = join(normalizedWorktreePath, 'node_modules')
    if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
      try {
        const ignored = this.tryExecGit(['-C', inspection.topLevelDir, 'check-ignore', '-q', 'node_modules'])
        if (ignored.ok) {
          symlinkSync(srcNodeModules, dstNodeModules, 'dir')
        }
      } catch {}
    }
    return {
      repoCommonDir: inspection.repoCommonDir,
      worktreePath: normalizedWorktreePath,
      branchName,
      baseRef,
      baseCommit,
      ticketId,
      generation: options.generation,
    }
  }

  cleanupWorktree(worktreePath: string, options: CleanupWorktreeOptions = {}): WorktreeCleanupResult {
    if (isNoWorkspace(worktreePath)) {
      return {
        removed: false,
        preserved: false,
        dirty: false,
        reason: '无目录会话无 worktree 可回收',
        worktreePath: NO_WORKSPACE_SCOPE,
      }
    }

    const managedRoot = normalizeExistingOrResolved(this.paths.worktreeDir)
    const normalizedPath = normalizeExistingOrResolved(worktreePath)
    if (!isPathStrictlyInsideDir(normalizedPath, managedRoot)) {
      throw new Error(`拒绝回收非受管 worktree 目录: ${normalizedPath}`)
    }

    if (!existsSync(normalizedPath)) {
      return {
        removed: false,
        preserved: false,
        dirty: false,
        reason: 'worktree 目录不存在',
        worktreePath: normalizedPath,
      }
    }

    const inspection = this.inspectWorkspace(normalizedPath)
    const statusProbe = this.tryExecGit(['-C', normalizedPath, 'status', '--porcelain', '--untracked-files=all'])
    if (!statusProbe.ok) {
      return {
        removed: false,
        preserved: true,
        dirty: true,
        reason: `无法确认 worktree 干净度，已保留现场: ${statusProbe.message}`,
        worktreePath: normalizedPath,
        ...(inspection.isGitRepo ? { repoCommonDir: inspection.repoCommonDir } : {}),
      }
    }

    const rawStatus = parsePorcelainStatus(statusProbe.stdout)
    const mainTop = inspection.isLinkedWorktree && basename(inspection.repoCommonDir) === '.git' ? dirname(inspection.repoCommonDir) : undefined
    const filteredFiles = filterManagedPorcelainFiles(normalizedPath, rawStatus.files, mainTop)
    const status = { dirty: filteredFiles.length > 0, files: filteredFiles, conflicts: rawStatus.conflicts }
    const outcome = options.outcome ?? 'completed'
    if (outcome === 'needs_reconcile' || outcome === 'failed') {
      return { removed: false, preserved: true, dirty: status.dirty, reason: `工单处于 ${outcome} 状态，保留 worktree 现场供核对`, worktreePath: normalizedPath, ...(inspection.isGitRepo ? { repoCommonDir: inspection.repoCommonDir } : {}) }
    }
    if (status.dirty) {
      return { removed: false, preserved: true, dirty: true, reason: `worktree 存在 ${status.files.length} 项未提交或未跟踪改动，保留现场避免丢失数据`, worktreePath: normalizedPath, ...(inspection.isGitRepo ? { repoCommonDir: inspection.repoCommonDir } : {}) }
    }
    if (!inspection.isGitRepo) {
      return { removed: false, preserved: true, dirty: false, reason: '目录非有效 Git worktree，拒绝自动删除', worktreePath: normalizedPath }
    }
    const branchProbe = this.tryExecGit(['-C', normalizedPath, 'symbolic-ref', '--short', '-q', 'HEAD'])
    const detectedBranch = options.branchName ?? (branchProbe.ok ? branchProbe.stdout.trim() : undefined)
    if (mainTop && isManagedWorktreeNodeModulesSymlink(normalizedPath, mainTop)) {
      try { unlinkSync(join(normalizedPath, 'node_modules')) } catch {}
    }
    const removeResult = this.tryExecGit(['--git-dir', inspection.repoCommonDir, 'worktree', 'remove', normalizedPath])
    if (!removeResult.ok) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `回收 worktree 失败，已保留现场: ${removeResult.message}`,
        worktreePath: normalizedPath,
        repoCommonDir: inspection.repoCommonDir,
      }
    }

    let branchDeleted: boolean | undefined
    let branchDeleteError: string | undefined
    if (options.deleteBranch && detectedBranch) {
      const delRes = this.tryExecGit(['--git-dir', inspection.repoCommonDir, 'branch', '-d', detectedBranch])
      branchDeleted = delRes.ok
      if (!delRes.ok) {
        branchDeleteError = delRes.message
      }
    }

    return {
      removed: true,
      preserved: false,
      dirty: false,
      reason: branchDeleted === false
        ? `已回收 worktree，但分支 ${detectedBranch} 通过 git branch -d 删除失败，已保留分支: ${branchDeleteError}`
        : '工作树干净，已回收 worktree',
      worktreePath: normalizedPath,
      repoCommonDir: inspection.repoCommonDir,
      ...(branchDeleted !== undefined ? { branchDeleted } : {}),
      ...(branchDeleteError !== undefined ? { branchDeleteError } : {}),
    }
  }

  reclaimCancelledWorktree(input: ReclaimCancelledWorktreeInput): WorktreeCleanupResult {
    const { tree } = input
    if (isNoWorkspace(tree.worktreePath) || isNoWorkspace(input.repoCommonDir)) {
      return {
        removed: false,
        preserved: false,
        dirty: false,
        reason: '无目录工单无 worktree 可回收',
        worktreePath: NO_WORKSPACE_SCOPE,
      }
    }
    const baseCommit = tree.baseCommit?.trim() ?? ''
    if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: '历史 worktree 缺少不可变 baseCommit 记录，按保守策略保留现场',
        worktreePath: tree.worktreePath,
        repoCommonDir: tree.repoCommonDir,
      }
    }
    if (tree.ticketId !== input.ticketId) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `worktree 工单归属不匹配（记录 ${tree.ticketId}，目标 ${input.ticketId}），已保留现场`,
        worktreePath: tree.worktreePath,
        repoCommonDir: tree.repoCommonDir,
      }
    }
    if (input.expectedGeneration !== undefined && tree.generation !== input.expectedGeneration) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `worktree 执行代次不匹配（记录 g${tree.generation}，目标 g${input.expectedGeneration}），已保留现场`,
        worktreePath: tree.worktreePath,
        repoCommonDir: tree.repoCommonDir,
      }
    }
    if (
      input.maxGeneration !== undefined
      && (!Number.isSafeInteger(tree.generation) || tree.generation < 1 || tree.generation > input.maxGeneration)
    ) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `worktree 执行代次（g${tree.generation}）超出工单当前代次（g${input.maxGeneration}），已保留现场`,
        worktreePath: tree.worktreePath,
        repoCommonDir: tree.repoCommonDir,
      }
    }
    const expectedRepoCommonDir = normalizeExistingOrResolved(input.repoCommonDir)
    const treeRepoCommonDir = normalizeExistingOrResolved(tree.repoCommonDir)
    if (treeRepoCommonDir !== expectedRepoCommonDir) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: 'worktree 仓库 repoCommonDir 不匹配，已保留现场',
        worktreePath: tree.worktreePath,
        repoCommonDir: treeRepoCommonDir,
      }
    }
    const managedRoot = normalizeExistingOrResolved(this.paths.worktreeDir)
    const normalizedPath = normalizeExistingOrResolved(tree.worktreePath)
    let expectedManagedPath: string
    try {
      const safeTicket = sanitizeSegment(tree.ticketId, 'ticketId')
      if (!Number.isSafeInteger(tree.generation) || tree.generation < 1) {
        throw new Error('generation 无效')
      }
      const repoHash8 = sha256Hex(expectedRepoCommonDir).slice(0, 8)
      expectedManagedPath = normalizeExistingOrResolved(join(managedRoot, repoHash8, `${safeTicket}-g${tree.generation}`))
    } catch {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: 'worktree 标识格式无效，已保留现场',
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }
    if (!isPathStrictlyInsideDir(normalizedPath, managedRoot) || normalizedPath !== expectedManagedPath) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: 'worktree 路径不符合受管规范路径，已保留现场',
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }
    if (!existsSync(normalizedPath)) {
      return {
        removed: false,
        preserved: false,
        dirty: false,
        reason: 'worktree 目录不存在',
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }

    const inspection = this.inspectWorkspace(normalizedPath)
    if (!inspection.isGitRepo || !inspection.isLinkedWorktree || inspection.repoCommonDir !== expectedRepoCommonDir) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: '目录非目标仓库的有效受管 linked worktree，已保留现场',
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }

    const branchProbe = this.tryExecGit(['-C', normalizedPath, 'symbolic-ref', '--short', '-q', 'HEAD'])
    const actualBranch = branchProbe.ok ? branchProbe.stdout.trim() : ''
    if (!branchProbe.ok || !actualBranch || actualBranch !== tree.branchName) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `worktree 当前检出分支（${actualBranch || 'detached'}）与记录分支（${tree.branchName}）不一致，已保留现场`,
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }

    const statusProbe = this.tryExecGit(['-C', normalizedPath, 'status', '--porcelain', '--ignored', '--untracked-files=all'])
    if (!statusProbe.ok) {
      return {
        removed: false,
        preserved: true,
        dirty: true,
        reason: `无法确认 worktree 干净度，已保留现场: ${statusProbe.message}`,
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }
    const rawStatus = parsePorcelainStatus(statusProbe.stdout)
    const mainTop = basename(expectedRepoCommonDir) === '.git' ? dirname(expectedRepoCommonDir) : undefined
    const filteredFiles = filterManagedPorcelainFiles(normalizedPath, rawStatus.files, mainTop)
    if (filteredFiles.length > 0) {
      return { removed: false, preserved: true, dirty: true, reason: `worktree 存在 ${filteredFiles.length} 项未提交、未跟踪或被忽略文件，已保留现场`, worktreePath: normalizedPath, repoCommonDir: expectedRepoCommonDir }
    }
    const headProbe = this.tryExecGit(['-C', normalizedPath, 'rev-parse', '--verify', 'HEAD^{commit}'])
    const headCommit = headProbe.ok ? headProbe.stdout.trim() : ''
    if (!headProbe.ok || headCommit !== baseCommit) {
      return { removed: false, preserved: true, dirty: false, reason: `worktree 当前 HEAD（${headCommit || 'unknown'}）与基线提交（${baseCommit}）不一致，存在新提交或基线变化，已保留现场`, worktreePath: normalizedPath, repoCommonDir: expectedRepoCommonDir }
    }
    if (mainTop && isManagedWorktreeNodeModulesSymlink(normalizedPath, mainTop)) {
      try { unlinkSync(join(normalizedPath, 'node_modules')) } catch {}
    }
    const removeResult = this.tryExecGit(['--git-dir', expectedRepoCommonDir, 'worktree', 'remove', normalizedPath])
    if (!removeResult.ok) {
      return {
        removed: false,
        preserved: true,
        dirty: false,
        reason: `回收 worktree 失败，已保留现场: ${removeResult.message}`,
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }

    const delRes = this.tryExecGit(['--git-dir', expectedRepoCommonDir, 'branch', '-d', tree.branchName])
    if (!delRes.ok) {
      return {
        removed: true,
        preserved: false,
        dirty: false,
        branchDeleted: false,
        branchDeleteError: delRes.message,
        reason: `已回收 worktree，但分支 ${tree.branchName} 通过 git branch -d 删除失败，已保留分支: ${delRes.message}`,
        worktreePath: normalizedPath,
        repoCommonDir: expectedRepoCommonDir,
      }
    }

    return {
      removed: true,
      preserved: false,
      dirty: false,
      branchDeleted: true,
      reason: '已取消工单 worktree 干净且无新提交，已自动回收 worktree 与分支',
      worktreePath: normalizedPath,
      repoCommonDir: expectedRepoCommonDir,
    }
  }

  private async readGit(cwd: string, args: string[]): Promise<string> {
    const result = await execFileAsync(this.gitBin, ['--no-optional-locks', ...args], {
      cwd, timeout: this.gitTimeoutMs, encoding: 'utf8',
    })
    return result.stdout
  }

  currentCommit(workspaceDir: string): string | undefined {
    const result = this.tryExecGit(['-C', workspaceDir, 'rev-parse', '--verify', 'HEAD^{commit}'])
    return result.ok ? result.stdout.trim() : undefined
  }

  inspectWorktreeStatus(workspaceDir: string): { readonly dirty: boolean; readonly files: readonly string[]; readonly conflicts: readonly string[] } {
    if (isNoWorkspace(workspaceDir)) return { dirty: false, files: [], conflicts: [] }
    const raw = parsePorcelainStatus(this.execGit(['-C', workspaceDir, 'status', '--porcelain', '--untracked-files=all']))
    const files = filterManagedPorcelainFiles(workspaceDir, raw.files)
    return { dirty: files.length > 0, files, conflicts: raw.conflicts }
  }

  diffFilesBetween(workspaceDir: string, baseCommit: string, headCommit: string): readonly string[] {
    const out = this.execGit(['-C', workspaceDir, 'diff', '--no-renames', '--name-only', '-z', `${baseCommit}..${headCommit}`])
    return [...new Set(out.split('\0').filter(Boolean))].sort()
  }

  isAncestorCommit(workspaceDir: string, baseCommit: string, headCommit: string): boolean {
    const res = this.tryExecGit(['-C', workspaceDir, 'merge-base', '--is-ancestor', baseCommit, headCommit])
    return res.ok
  }

  pruneDanglingWorktrees(activeTicketIds: ReadonlySet<string>, trashRoot = join(homedir(), '.Trash')): { readonly movedToTrash: string[]; readonly removedEmptyHashes: string[] } {
    const movedToTrash: string[] = []
    const removedEmptyHashes: string[] = []
    const wtRoot = this.paths.worktreeDir
    if (!existsSync(wtRoot)) return { movedToTrash, removedEmptyHashes }
    for (const hashEntry of readdirSync(wtRoot, { withFileTypes: true })) {
      if (!hashEntry.isDirectory() || !/^[0-9a-f]{8}$/i.test(hashEntry.name)) continue
      const hashDir = join(wtRoot, hashEntry.name)
      for (const subEntry of readdirSync(hashDir, { withFileTypes: true })) {
        if (!subEntry.isDirectory()) continue
        const ticketMatch = /^(T-\d+)-g\d+$/i.exec(subEntry.name)
        if (ticketMatch && activeTicketIds.has(ticketMatch[1]!.toUpperCase())) continue
        const subPath = join(hashDir, subEntry.name)
        const gitFile = join(subPath, '.git')
        let dangling = !existsSync(gitFile)
        if (!dangling) {
          try {
            const gm = lstatSync(gitFile).isFile() ? /^gitdir:\s*(.+)$/m.exec(readFileSync(gitFile, 'utf8')) : null
            if (gm?.[1] && !existsSync(resolve(subPath, gm[1].trim()))) dangling = true
          } catch {}
        }
        if (!dangling) continue
        mkdirSync(trashRoot, { recursive: true })
        renameSync(subPath, join(trashRoot, `sa-dangling-wt-${hashEntry.name}-${subEntry.name}-${Date.now()}-${movedToTrash.length}`))
        movedToTrash.push(subPath)
      }
      const remaining = readdirSync(hashDir)
      if (remaining.every(name => name === '.DS_Store')) {
        for (const name of remaining) try { unlinkSync(join(hashDir, name)) } catch {}
        try { rmdirSync(hashDir); removedEmptyHashes.push(hashDir) } catch {}
      }
    }
    return { movedToTrash, removedEmptyHashes }
  }

  commitIsolatedWorktreeChanges(tree: AllocatedWorktree, title: string): { readonly committed: boolean; readonly commit?: string } {
    const managedRoot = normalizeExistingOrResolved(this.paths.worktreeDir)
    const normalizedPath = normalizeExistingOrResolved(tree.worktreePath)
    if (!isPathStrictlyInsideDir(normalizedPath, managedRoot)) throw new Error(`拒绝自动提交非受管 worktree 目录: ${normalizedPath}`)
    const inspection = this.inspectWorkspace(normalizedPath)
    const expectedCommonDir = normalizeExistingOrResolved(tree.repoCommonDir)
    if (!inspection.isGitRepo || !inspection.isLinkedWorktree || inspection.repoCommonDir !== expectedCommonDir) {
      throw new Error(`工作树仓库校验失败，拒绝自动提交: ${normalizedPath}`)
    }
    const raw = this.execGit(['-C', normalizedPath, 'status', '--porcelain', '-z', '--untracked-files=all'])
    const tokens = raw.split('\0').filter(Boolean)
    const paths: string[] = []
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i]!
      const code = entry.slice(0, 2)
      const p1 = entry.slice(3)
      if (CONFLICT_PORCELAIN_CODES.has(code)) throw new Error(`隔离写工作树存在未解决的合并冲突: ${p1}`)
      if (p1) paths.push(p1)
      if ((code[0] === 'R' || code[0] === 'C') && i + 1 < tokens.length) paths.push(tokens[++i]!)
    }
    const isManagedNm = isManagedWorktreeNodeModulesSymlink(normalizedPath)
    const filtered = [...new Set(paths)].filter(p => !(p === 'node_modules' && isManagedNm) && basename(p) !== '.DS_Store')
    const protectedRe = /(?:^|\/)(?:\.env(?:\..+)?|credentials\.json|id_rsa|id_ed25519|\.gemini|\.codex|\.scratch)(?:\/|$)|\.(?:pem|key)$/i
    for (const p of filtered) {
      if (protectedRe.test(p)) throw new Error(`隔离写工作树包含受保护或临时路径（${p}），拒绝自动提交`)
    }
    if (filtered.length === 0) return { committed: false, commit: this.currentCommit(normalizedPath) }
    this.execGit(['-C', normalizedPath, 'add', '-A', '--', ...filtered])
    const gitArgs: string[] = ['-C', normalizedPath]
    const gitName = this.tryExecGit(['-C', normalizedPath, 'config', '--get', 'user.name'])
    if (!gitName.ok || !gitName.stdout.trim()) gitArgs.push('-c', 'user.name=Super Agent')
    const gitEmail = this.tryExecGit(['-C', normalizedPath, 'config', '--get', 'user.email'])
    if (!gitEmail.ok || !gitEmail.stdout.trim()) gitArgs.push('-c', 'user.email=super-agent@localhost')
    const cleanTitle = title.replace(/\bt-\d+\b/gi, '').replace(/\s+/g, ' ').trim() || 'update worktree'
    const msg = /^(?:feat|fix|docs|refactor|chore|test|perf|ci)(?:\([^)]+\))?!?:/.test(cleanTitle) ? cleanTitle : `chore: ${cleanTitle}`
    this.execGit([...gitArgs, 'commit', '-m', msg])
    return { committed: true, commit: this.currentCommit(normalizedPath) }
  }

  prepareIsolatedWriteReport(input: {
    readonly tree: AllocatedWorktree
    readonly title: string
    readonly adapter: string | undefined
    readonly reportSource?: 'report' | 'missed_recovery' | 'resume_verification'
  }): { readonly ok: true; readonly headCommit: string } | { readonly ok: false; readonly error: string } {
    const isCodex = input.adapter === 'codex-app-server'
    if (isCodex && input.reportSource !== 'missed_recovery') {
      try {
        this.commitIsolatedWorktreeChanges(input.tree, input.title)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const wtStatus = this.inspectWorktreeStatus(input.tree.worktreePath)
    if (wtStatus.dirty) {
      return {
        ok: false,
        error: isCodex
          ? `隔离写工作树仍存在 ${wtStatus.files.length} 项未提交改动（${wtStatus.files.slice(0, 5).join(', ')}）。请检查冲突或受保护文件（无需自行执行 git commit）。`
          : `隔离写工作树仍存在 ${wtStatus.files.length} 项未提交改动（${wtStatus.files.slice(0, 5).join(', ')}）。请先精确暂存目标文件并执行本地 git commit（严禁 git add -A 与 git push），确认工作树干净后再调用 sa_worker_report。`,
      }
    }
    const headCommit = this.currentCommit(input.tree.worktreePath)
    if (!headCommit || headCommit === input.tree.baseCommit) {
      return {
        ok: false,
        error: isCodex
          ? '隔离写工作树相对基线尚无新改动。若无需修改文件，请以 accepted: false 说明原因。'
          : '隔离写工作树相对基线尚无新提交。请先将本次修改执行本地 git commit（严禁 git push）后再调用 sa_worker_report；若无需修改文件，请以 accepted: false 说明原因。',
      }
    }
    return { ok: true, headCommit }
  }

  tryFastForwardLocalOnly(
    mainWorkspaceDir: string,
    tree: AllocatedWorktree,
  ): {
    readonly merged: boolean
    readonly branchName: string
    readonly commit?: string
    readonly mainBranch?: string
    readonly reason: string
    readonly hintCommand?: string
  } {
    const commit = this.currentCommit(tree.worktreePath)
    if (!commit) return { merged: false, branchName: tree.branchName, reason: '独立工作树缺少有效提交' }
    if (commit === tree.baseCommit) return { merged: false, branchName: tree.branchName, commit, reason: '独立工作树未产生新提交' }
    const wtStatus = this.inspectWorktreeStatus(tree.worktreePath)
    if (wtStatus.dirty) return { merged: false, branchName: tree.branchName, commit, reason: '独立工作树存在未提交改动，已保留分支等待处理', hintCommand: `git -C ${mainWorkspaceDir} merge ${tree.branchName}` }
    const mainInsp = this.inspectWorkspace(mainWorkspaceDir)
    if (!mainInsp.isGitRepo) return { merged: false, branchName: tree.branchName, commit, reason: '主工作区不是有效 Git 仓库，已保留独立分支', hintCommand: `git merge ${tree.branchName}` }
    const mainStatus = this.inspectWorktreeStatus(mainWorkspaceDir)
    if (mainStatus.dirty) return { merged: false, branchName: tree.branchName, commit, reason: '主工作区存在未提交改动，未自动合入', hintCommand: `git merge ${tree.branchName}` }
    const branchRes = this.tryExecGit(['-C', mainWorkspaceDir, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
    const mainBranch = branchRes.ok ? branchRes.stdout.trim() : ''
    if (!mainBranch) return { merged: false, branchName: tree.branchName, commit, reason: '主工作区处于游离 HEAD 状态，未自动合入', hintCommand: `git merge ${tree.branchName}` }
    const mainHead = this.currentCommit(mainWorkspaceDir)
    if (!mainHead || !this.isAncestorCommit(mainWorkspaceDir, mainHead, commit)) return { merged: false, branchName: tree.branchName, commit, mainBranch, reason: `主工作区分支 ${mainBranch} 已产生新提交，无法快进合入`, hintCommand: `git merge ${tree.branchName}` }
    const mergeRes = this.tryExecGit(['-C', mainWorkspaceDir, 'merge', '--ff-only', commit])
    if (!mergeRes.ok) return { merged: false, branchName: tree.branchName, commit, mainBranch, reason: `快进合入 ${mainBranch} 失败: ${mergeRes.message}`, hintCommand: `git merge ${tree.branchName}` }
    return { merged: true, branchName: tree.branchName, commit, mainBranch, reason: `已快进合入主工作区分支 ${mainBranch} (${commit.slice(0, 12)})` }
  }
}

async function defaultRunCommand(
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<CommandRunResult> {
  const [bin, ...args] = command
  if (!bin) throw new Error('验收命令不能为空')
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const exitCode = typeof err.code === 'number' ? err.code : 1
    return {
      exitCode,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '命令执行失败',
    }
  }
}

function assertValidVerifyCommand(cmd: unknown): asserts cmd is readonly string[] {
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every(part => typeof part === 'string' && part.trim().length > 0)) {
    throw new Error('项目验收命令配置无效')
  }
}

function verificationCommands(
  options: WorkspaceLandingGateOptions, original: WorkspaceInspection, actual: WorkspaceInspection,
): readonly (readonly string[])[] {
  const commands = [...options.verifyCommands ?? []]
  const projectRoot = original.topLevelDir ?? original.workspaceDir
  const suffix = relative(projectRoot, original.workspaceDir)
  const roots = new Set([projectRoot, actual.topLevelDir ?? actual.workspaceDir])
  if (original.isGitRepo && basename(original.repoCommonDir) === '.git') roots.add(dirname(original.repoCommonDir))
  const keys = new Set([original.repoCommonDir])
  for (const root of roots) {
    keys.add(root)
    let path = root
    for (const segment of suffix.split('/').filter(Boolean)) {
      path = join(path, segment)
      keys.add(path)
    }
  }
  for (const [dir, group] of Object.entries(options.verification ?? {})) {
    if (keys.has(normalizeExistingOrResolved(dir))) {
      if (!Array.isArray(group) || !group.length) throw new Error('项目验收命令为空')
      for (const cmd of group) assertValidVerifyCommand(cmd)
      commands.push(...group)
    }
  }
  for (const cmd of commands) assertValidVerifyCommand(cmd)
  return commands
}

export function resolveVerificationCommands(
  options: WorkspaceLandingGateOptions, original: WorkspaceInspection, actual: WorkspaceInspection,
): readonly (readonly string[])[] {
  return verificationCommands(options, original, actual)
}

export function createWorkspaceLandingGate(options: WorkspaceLandingGateOptions = {}): LandingGateCheck {
  const manager = options.workspaceManager ?? new WorkspaceManager()
  const runCommand = options.runCommand ?? defaultRunCommand
  const timeoutMs = options.commandTimeoutMs ?? 120_000

  return async (ctx: LandingGateContext): Promise<LandingGateResult> => {
    if (isNoWorkspace(ctx.workspaceDir)) {
      return { passed: true }
    }

    if (!existsSync(ctx.workspaceDir)) {
      return {
        passed: false,
        summary: `工作目录不存在: ${ctx.workspaceDir}`,
      }
    }

    const inspection = manager.inspectWorkspace(ctx.workspaceDir)
    const original = options.originalWorkspaceDir ? manager.inspectWorkspace(options.originalWorkspaceDir) : inspection
    if (original.repoCommonDir !== inspection.repoCommonDir
      || relative(original.topLevelDir ?? original.workspaceDir, original.workspaceDir)
        !== relative(inspection.topLevelDir ?? inspection.workspaceDir, inspection.workspaceDir)) {
      return { passed: false, summary: '验收目录与派单目录的仓库或相对路径不一致' }
    }
    const requireClean = ctx.requireCleanWorktree ?? options.requireCleanWorktree ?? (ctx.accessMode === 'write')
    const commit = inspection.isGitRepo ? manager.currentCommit(inspection.workspaceDir) : undefined
    if ((ctx.gitDeliveryMode !== 'local_only' || ctx.baseCommit !== undefined) && !commit) {
      return { passed: false, summary: '缺少可核验的 Git 提交' }
    }
    const evidence: unknown[] = []
    let workspaceInspectionRecord: Record<string, unknown> | undefined

    if (inspection.isGitRepo) {
      if (
        !isNoWorkspace(ctx.repoCommonDir)
        && ctx.repoCommonDir !== inspection.repoCommonDir
        && ctx.repoCommonDir !== inspection.workspaceDir
        && ctx.repoCommonDir !== inspection.topLevelDir
      ) {
        return {
          passed: false,
          summary: `工作区 repoCommonDir 不一致：预期 ${ctx.repoCommonDir}，实际 ${inspection.repoCommonDir}`,
        }
      }

      const status = manager.inspectWorktreeStatus(inspection.workspaceDir)
      if (status.conflicts.length > 0) {
        return {
          passed: false,
          summary: `工作区存在未解决的合并冲突（${status.conflicts.length} 项）`,
          evidence: [{ kind: 'git_conflicts', files: status.conflicts }],
        }
      }

      if (requireClean && status.dirty) {
        return {
          passed: false,
          summary: `工作树不干净，存在 ${status.files.length} 项未提交或未跟踪改动`,
          evidence: [{ kind: 'git_dirty', files: status.files }],
        }
      }
      if (ctx.baseCommit !== undefined) {
        if (!commit || commit === ctx.baseCommit) {
          return {
            passed: false,
            summary: '受管分支相对基线尚无新提交，请先提交本次改动再报验',
            evidence: [{ kind: 'git_no_new_commit', baseCommit: ctx.baseCommit, commit: commit ?? null }],
          }
        }
        if (!manager.isAncestorCommit(inspection.workspaceDir, ctx.baseCommit, commit)) {
          return {
            passed: false,
            summary: `当前提交 ${commit} 不继承自基线提交 ${ctx.baseCommit}`,
            evidence: [{ kind: 'git_base_mismatch', baseCommit: ctx.baseCommit, commit }],
          }
        }
        const changedFiles = manager.diffFilesBetween(inspection.workspaceDir, ctx.baseCommit, commit)
        if (changedFiles.length === 0) {
          return {
            passed: false,
            summary: '新提交相对基线无实际文件差异（空提交），禁止进入复核',
            evidence: [{ kind: 'git_empty_diff', baseCommit: ctx.baseCommit, commit }],
          }
        }
      }
      workspaceInspectionRecord = {
        kind: 'workspace_inspection',
        originalWorkspaceDir: original.workspaceDir,
        projectRoot: original.topLevelDir,
        commit,
        ...(ctx.baseCommit ? { baseCommit: ctx.baseCommit } : {}),
        repoCommonDir: inspection.repoCommonDir,
        workspaceDir: inspection.workspaceDir,
        isLinkedWorktree: inspection.isLinkedWorktree ?? false,
        dirty: status.dirty,
      }
      evidence.push(workspaceInspectionRecord)
    }

    let commands: readonly (readonly string[])[]
    try {
      commands = ctx.expectedVerifyCommands !== undefined
        ? ctx.expectedVerifyCommands.map(cmd => {
            assertValidVerifyCommand(cmd)
            return [...cmd]
          })
        : verificationCommands(options, original, inspection)
    } catch (error) {
      return {
        passed: false,
        summary: error instanceof Error ? error.message : String(error),
        evidence,
      }
    }
    const testsConfigured = commands.length > 0
    const verifyCommands: {
      readonly command: readonly string[]
      readonly cwd: string
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
      readonly truncated: boolean
    }[] = []
    for (const command of commands) {
      let result: CommandRunResult
      try {
        result = await runCommand(command, inspection.workspaceDir, timeoutMs)
      } catch (error) {
        return {
          passed: false,
          summary: `验收命令配置或执行异常 (${command.join(' ')}): ${error instanceof Error ? error.message : String(error)}`,
          evidence,
          testsConfigured,
          verifyCommands,
          ...(workspaceInspectionRecord ? { workspaceInspection: workspaceInspectionRecord } : {}),
        }
      }
      const truncated = result.stdout.length > 2000 || result.stderr.length > 2000
      const rec = {
        command: [...command],
        cwd: inspection.workspaceDir,
        exitCode: result.exitCode,
        stdout: result.stdout.slice(0, 2000),
        stderr: result.stderr.slice(0, 2000),
        truncated,
      }
      verifyCommands.push(rec)
      evidence.push({
        kind: 'verify_command',
        ...rec,
      })
      if (result.exitCode !== 0) {
        return {
          passed: false,
          summary: `验收命令执行失败 (${command.join(' ')}): exit ${result.exitCode}`,
          evidence,
          testsConfigured,
          expectedVerifyCommands: commands,
          verifyCommands,
          ...(workspaceInspectionRecord ? { workspaceInspection: workspaceInspectionRecord } : {}),
        }
      }
    }

    if (inspection.isGitRepo && (commands.length > 0 || requireClean)) {
      const latest = manager.inspectWorktreeStatus(inspection.workspaceDir)
      if ((requireClean && latest.dirty) || latest.conflicts.length || manager.currentCommit(inspection.workspaceDir) !== commit) {
        return {
          passed: false,
          summary: '验收期间 Git 提交或工作树状态已变化',
          evidence,
          testsConfigured,
          expectedVerifyCommands: commands,
          verifyCommands,
          ...(workspaceInspectionRecord ? { workspaceInspection: workspaceInspectionRecord } : {}),
        }
      }
    }
    return {
      passed: true,
      ...(commit ? { verifiedCommit: commit } : {}),
      summary: '工作区一致性与验收检查通过',
      evidence,
      testsConfigured,
      expectedVerifyCommands: commands,
      verifyCommands,
      ...(workspaceInspectionRecord ? { workspaceInspection: workspaceInspectionRecord } : {}),
    }
  }
}
