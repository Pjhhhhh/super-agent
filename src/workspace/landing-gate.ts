/** @author Pjh */
import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import {
  isNoWorkspace,
  type HostRoutingSettings,
  type LandingGateCheck,
  type LandingGateContext,
  type LandingGateResult,
} from '../contracts.ts'
import { resolveCanonicalPath } from '../path-isolation.ts'
import type { WorkspaceInspection, WorkspaceManager } from '../workspace-manager.ts'

const execFileAsync = promisify(execFileCb)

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
  return resolveCanonicalPath(trimmed, process.cwd(), { throwNonEnoent: true })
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
  options: WorkspaceLandingGateOptions,
  original: WorkspaceInspection,
  actual: WorkspaceInspection,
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
  options: WorkspaceLandingGateOptions,
  original: WorkspaceInspection,
  actual: WorkspaceInspection,
): readonly (readonly string[])[] {
  return verificationCommands(options, original, actual)
}

export function createWorkspaceLandingGateWithManager(
  options: WorkspaceLandingGateOptions,
  createDefaultManager: () => WorkspaceManager,
): LandingGateCheck {
  const manager = options.workspaceManager ?? createDefaultManager()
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
