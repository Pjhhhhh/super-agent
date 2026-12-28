import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createConsistencyBackup, inspectExistingSqliteStartupSha } from './backup.ts'
import { installHostHooks } from './hooks-config.ts'
import { installLaunchdAgents } from './launchd.ts'
import { resolveDefaultReleasesRoot, type SuperAgentPaths } from './paths.ts'

export interface DeployReleaseOptions {
  readonly sourceRepoDir: string
  readonly ref?: string
  readonly releasesRoot?: string
  readonly paths: SuperAgentPaths
  readonly plistDir?: string
  readonly loadLaunchd?: boolean
  readonly syncHooks?: boolean
  readonly agyHooksPath?: string
  readonly codexHooksPath?: string
  readonly skipChecks?: boolean
  readonly skipInstall?: boolean
  readonly healthTimeoutMs?: number
  readonly healthPort?: number | (() => number | null)
  readonly backupFn?: (gitSha: string) => unknown
  readonly restartFn?: (context: {
    readonly currentLink: string
    readonly releaseDir: string
    readonly cliEntry: string
    readonly sourceRepoDir: string
    readonly gitSha: string | null
    readonly isRollback: boolean
  }) => Promise<void> | void
  readonly canaryFn?: (context: {
    readonly releaseDir: string
    readonly currentLink: string
    readonly gitSha: string
  }) => Promise<{ readonly ok: boolean; readonly error?: string }>
  readonly now?: () => string
}

export interface DeployReleaseResult {
  readonly ok: boolean
  readonly gitSha: string
  readonly fullSha: string
  readonly releaseDir: string
  readonly currentLink: string
  readonly previousReleaseDir: string | null
  readonly activeReleaseDir: string | null
  readonly rolledBack: boolean
  readonly backupCreated: boolean
  readonly healthOk: boolean
  readonly canaryOk: boolean | null
  readonly hooksSynced?: boolean
  readonly error?: string
}

export interface RollbackReleaseOptions {
  readonly releasesRoot?: string
  readonly paths: SuperAgentPaths
  readonly plistDir?: string
  readonly loadLaunchd?: boolean
  readonly syncHooks?: boolean
  readonly agyHooksPath?: string
  readonly codexHooksPath?: string
  readonly sourceRepoDir?: string
  readonly restartFn?: DeployReleaseOptions['restartFn']
  readonly healthTimeoutMs?: number
  readonly healthPort?: number | (() => number | null)
}

export interface RollbackReleaseResult {
  readonly ok: boolean
  readonly currentLink: string
  readonly previousReleaseDir: string | null
  readonly activeReleaseDir: string | null
  readonly hooksSynced?: boolean
  readonly error?: string
}

function readLinkTargetSafe(linkPath: string): string | null {
  try {
    if (!existsSync(linkPath) && !lstatSync(linkPath).isSymbolicLink()) return null
  } catch {
    return null
  }
  try {
    const stat = lstatSync(linkPath)
    if (!stat.isSymbolicLink()) return null
    const raw = readlinkSync(linkPath)
    return resolve(dirname(linkPath), raw)
  } catch {
    return null
  }
}

function atomicSwitchSymlink(linkPath: string, targetDir: string): void {
  mkdirSync(dirname(linkPath), { recursive: true, mode: 0o755 })
  const tmpLink = `${linkPath}.next.${process.pid}.${Date.now()}`
  try { unlinkSync(tmpLink) } catch {}
  symlinkSync(targetDir, tmpLink, 'dir')
  renameSync(tmpLink, linkPath)
}

function resolveGitRev(repoDir: string, ref: string, short: boolean): string {
  const args = short ? ['-C', repoDir, 'rev-parse', '--short', ref] : ['-C', repoDir, 'rev-parse', ref]
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim()
}

function resolveDaemonPort(paths: SuperAgentPaths, override?: number | (() => number | null)): number | null {
  if (typeof override === 'function') return override()
  if (typeof override === 'number' && Number.isSafeInteger(override) && override > 0) return override
  try {
    const raw = JSON.parse(readFileSync(paths.daemonInfoPath, 'utf8')) as { port?: unknown }
    return typeof raw.port === 'number' && Number.isSafeInteger(raw.port) && raw.port > 0 ? raw.port : null
  } catch {
    return null
  }
}

async function waitForReleaseHealth(
  paths: SuperAgentPaths,
  expectedSha: string | null,
  timeoutMs: number,
  portOverride?: number | (() => number | null),
  rejectedSha?: string | null,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const deadline = Date.now() + Math.max(100, timeoutMs)
  let lastError = '守护进程健康检查超时'
  while (Date.now() < deadline) {
    const port = resolveDaemonPort(paths, portOverride)
    if (port) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.timeout(Math.min(2_000, Math.max(200, deadline - Date.now()))),
        })
        if (res.ok) {
          const body = await res.json() as { ok?: unknown; buildInfo?: { gitSha?: string | null } }
          const actualSha = body.buildInfo?.gitSha ?? null
          if (body.ok === true && (!expectedSha || actualSha === expectedSha) && (!rejectedSha || actualSha !== rejectedSha)) {
            return { ok: true }
          }
          lastError = rejectedSha && actualSha === rejectedSha
            ? `回滚后仍运行故障版本 ${actualSha}`
            : `健康检查版本不匹配（期望 ${expectedSha ?? 'any'}，实际 ${actualSha ?? 'null'}）`
        } else {
          lastError = `健康检查 HTTP ${res.status}`
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
    } else {
      lastError = '未发现守护进程监听端口'
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise(r => setTimeout(r, Math.min(150, remaining)))
  }
  return { ok: false, error: lastError }
}

function chooseReleaseDir(releasesDir: string, shortSha: string): string {
  const base = join(releasesDir, shortSha)
  if (!existsSync(base)) return base
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  let candidate = join(releasesDir, `${shortSha}-${stamp}`)
  let idx = 1
  while (existsSync(candidate)) {
    candidate = join(releasesDir, `${shortSha}-${stamp}-${idx++}`)
  }
  return candidate
}

function extractArchiveToDir(sourceRepoDir: string, fullSha: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o755 })
  const archive = execFileSync('git', ['-C', sourceRepoDir, 'archive', '--format=tar', fullSha], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  })
  execFileSync('tar', ['-xf', '-', '-C', destDir], {
    input: archive,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60_000,
  })
}

export async function deployRelease(options: DeployReleaseOptions): Promise<DeployReleaseResult> {
  const sourceRepoDir = resolve(options.sourceRepoDir)
  const ref = options.ref?.trim() || 'HEAD'
  const releasesRoot = resolveDefaultReleasesRoot(options.releasesRoot)
  const releasesDir = join(releasesRoot, 'releases')
  const currentLink = join(releasesRoot, 'current')
  const previousLink = join(releasesRoot, 'previous')
  const healthTimeoutMs = options.healthTimeoutMs ?? 10_000
  const nowIso = (options.now ?? (() => new Date().toISOString()))()

  const fullSha = resolveGitRev(sourceRepoDir, ref, false)
  const shortSha = resolveGitRev(sourceRepoDir, fullSha, true)

  mkdirSync(releasesDir, { recursive: true, mode: 0o755 })
  const stagingDir = join(releasesDir, `.staging-${shortSha}-${process.pid}-${Date.now()}`)
  const targetReleaseDir = chooseReleaseDir(releasesDir, shortSha)

  try {
    extractArchiveToDir(sourceRepoDir, fullSha, stagingDir)
    writeFileSync(
      join(stagingDir, '.release-meta.json'),
      `${JSON.stringify({
        gitSha: shortSha,
        fullSha,
        deployedAt: nowIso,
        sourceRepoDir,
        releaseDir: targetReleaseDir,
      }, null, 2)}\n`,
      { mode: 0o644 },
    )
    if (!options.skipInstall) {
      execFileSync('npm', ['ci'], { cwd: stagingDir, stdio: 'inherit', timeout: 300_000 })
    }
    if (!options.skipChecks) {
      execFileSync('npm', ['run', 'check'], { cwd: stagingDir, stdio: 'inherit', timeout: 300_000 })
      execFileSync('npm', ['run', 'verify:isolated'], { cwd: stagingDir, stdio: 'inherit', timeout: 1_500_000 })
    }
    renameSync(stagingDir, targetReleaseDir)
  } catch (err) {
    try { rmSync(stagingDir, { recursive: true, force: true }) } catch {}
    throw err
  }

  let backupCreated = false
  if (options.backupFn) {
    options.backupFn(shortSha)
    backupCreated = true
  } else {
    const dbState = inspectExistingSqliteStartupSha(options.paths.dbPath)
    if (dbState.nonEmpty) {
      createConsistencyBackup({
        backupsDir: options.paths.backupsDir,
        reason: 'upgrade',
        gitSha: shortSha,
        dbPath: options.paths.dbPath,
        now: options.now,
      })
      backupCreated = true
    }
  }

  const previousReleaseDir = readLinkTargetSafe(currentLink)
  if (previousReleaseDir && existsSync(previousReleaseDir)) {
    atomicSwitchSymlink(previousLink, previousReleaseDir)
  }
  atomicSwitchSymlink(currentLink, targetReleaseDir)

  const cliEntry = join(currentLink, 'src', 'cli.ts')
  let hooksSynced = false
  const applyRuntime = async (releaseDir: string, gitSha: string | null, isRollback: boolean) => {
    installLaunchdAgents({
      paths: options.paths,
      cliEntry,
      releaseDir,
      sourceRepoDir,
      plistDir: options.plistDir,
      load: options.loadLaunchd === true && !options.restartFn,
    })
    if (options.syncHooks === true) {
      installHostHooks({
        homeDir: options.paths.homeDir,
        agyHooksPath: options.agyHooksPath,
        codexHooksPath: options.codexHooksPath,
        hookScriptPath: join(currentLink, 'bin', 'auto-route-hook.mjs'),
        gitSha: gitSha ?? undefined,
      })
      hooksSynced = true
    }
    if (options.restartFn) {
      await options.restartFn({ currentLink, releaseDir, cliEntry, sourceRepoDir, gitSha, isRollback })
    }
  }

  const rollbackIfPossible = async (reason: string, canaryResult: boolean | null = null): Promise<DeployReleaseResult> => {
    if (!previousReleaseDir || !existsSync(previousReleaseDir)) {
      return {
        ok: false,
        gitSha: shortSha,
        fullSha,
        releaseDir: targetReleaseDir,
        currentLink,
        previousReleaseDir,
        activeReleaseDir: targetReleaseDir,
        rolledBack: false,
        backupCreated,
        healthOk: false,
        canaryOk: canaryResult,
        hooksSynced,
        error: reason,
      }
    }
    atomicSwitchSymlink(currentLink, previousReleaseDir)
    let prevSha: string | null = null
    try {
      const meta = JSON.parse(readFileSync(join(previousReleaseDir, '.release-meta.json'), 'utf8')) as { gitSha?: unknown }
      prevSha = typeof meta.gitSha === 'string' ? meta.gitSha : null
    } catch {}
    await applyRuntime(previousReleaseDir, prevSha, true)
    const shouldVerifyRollback = Boolean(options.loadLaunchd || options.restartFn || options.healthPort !== undefined)
    let rollbackOk = true
    let rollbackErr = ''
    if (shouldVerifyRollback) {
      const rbHealth = await waitForReleaseHealth(options.paths, prevSha, healthTimeoutMs, options.healthPort, shortSha)
      rollbackOk = rbHealth.ok
      if (!rbHealth.ok) rollbackErr = `；回滚健康检查失败: ${rbHealth.error ?? '未知错误'}`
    }
    return {
      ok: false,
      gitSha: shortSha,
      fullSha,
      releaseDir: targetReleaseDir,
      currentLink,
      previousReleaseDir,
      activeReleaseDir: previousReleaseDir,
      rolledBack: rollbackOk,
      backupCreated,
      healthOk: false,
      canaryOk: canaryResult,
      hooksSynced,
      error: `${reason}${rollbackErr}`,
    }
  }

  try {
    await applyRuntime(targetReleaseDir, shortSha, false)
  } catch (err) {
    return rollbackIfPossible(`启动新版本失败: ${err instanceof Error ? err.message : String(err)}`)
  }

  const shouldCheckHealth = Boolean(options.loadLaunchd || options.restartFn || options.healthPort !== undefined)
  let healthOk = true
  if (shouldCheckHealth) {
    const health = await waitForReleaseHealth(options.paths, shortSha, healthTimeoutMs, options.healthPort)
    healthOk = health.ok
    if (!health.ok) {
      return rollbackIfPossible(health.error ?? '新版本健康检查未通过')
    }
  }

  let canaryOk: boolean | null = null
  if (options.canaryFn) {
    let canary: { readonly ok: boolean; readonly error?: string }
    try {
      canary = await options.canaryFn({ releaseDir: targetReleaseDir, currentLink, gitSha: shortSha })
    } catch (err) {
      return rollbackIfPossible(`金丝雀验收异常: ${err instanceof Error ? err.message : String(err)}`, false)
    }
    canaryOk = canary.ok
    if (!canary.ok) {
      return rollbackIfPossible(`金丝雀验收失败: ${canary.error ?? '未通过'}`, false)
    }
  }

  return {
    ok: true,
    gitSha: shortSha,
    fullSha,
    releaseDir: targetReleaseDir,
    currentLink,
    previousReleaseDir,
    activeReleaseDir: targetReleaseDir,
    rolledBack: false,
    backupCreated,
    healthOk,
    canaryOk,
    hooksSynced,
  }
}

export async function rollbackRelease(options: RollbackReleaseOptions): Promise<RollbackReleaseResult> {
  const releasesRoot = resolveDefaultReleasesRoot(options.releasesRoot)
  const currentLink = join(releasesRoot, 'current')
  const previousLink = join(releasesRoot, 'previous')
  const previousReleaseDir = readLinkTargetSafe(previousLink)
  if (!previousReleaseDir || !existsSync(previousReleaseDir)) {
    return {
      ok: false,
      currentLink,
      previousReleaseDir: null,
      activeReleaseDir: readLinkTargetSafe(currentLink),
      error: '未找到可回滚的 previous 发布版本',
    }
  }
  const priorCurrent = readLinkTargetSafe(currentLink)
  let failedSha: string | null = null
  if (priorCurrent && existsSync(priorCurrent)) {
    try {
      const failedMeta = JSON.parse(readFileSync(join(priorCurrent, '.release-meta.json'), 'utf8')) as { gitSha?: unknown }
      failedSha = typeof failedMeta.gitSha === 'string' ? failedMeta.gitSha : null
    } catch {}
  }
  atomicSwitchSymlink(currentLink, previousReleaseDir)
  if (priorCurrent && priorCurrent !== previousReleaseDir && existsSync(priorCurrent)) {
    atomicSwitchSymlink(previousLink, priorCurrent)
  }
  let targetSha: string | null = null
  let metaSourceRepo: string | undefined = options.sourceRepoDir
  try {
    const meta = JSON.parse(readFileSync(join(previousReleaseDir, '.release-meta.json'), 'utf8')) as {
      gitSha?: unknown
      sourceRepoDir?: unknown
    }
    targetSha = typeof meta.gitSha === 'string' ? meta.gitSha : null
    if (!metaSourceRepo && typeof meta.sourceRepoDir === 'string') metaSourceRepo = meta.sourceRepoDir
  } catch {}
  const cliEntry = join(currentLink, 'src', 'cli.ts')
  installLaunchdAgents({
    paths: options.paths,
    cliEntry,
    releaseDir: previousReleaseDir,
    sourceRepoDir: metaSourceRepo,
    plistDir: options.plistDir,
    load: options.loadLaunchd === true && !options.restartFn,
  })
  let hooksSynced = false
  if (options.syncHooks === true) {
    installHostHooks({
      homeDir: options.paths.homeDir,
      agyHooksPath: options.agyHooksPath,
      codexHooksPath: options.codexHooksPath,
      hookScriptPath: join(currentLink, 'bin', 'auto-route-hook.mjs'),
      gitSha: targetSha ?? undefined,
    })
    hooksSynced = true
  }
  if (options.restartFn) {
    await options.restartFn({
      currentLink,
      releaseDir: previousReleaseDir,
      cliEntry,
      sourceRepoDir: metaSourceRepo ?? previousReleaseDir,
      gitSha: targetSha,
      isRollback: true,
    })
  }
  if (options.loadLaunchd || options.restartFn || options.healthPort !== undefined) {
    const health = await waitForReleaseHealth(
      options.paths,
      targetSha,
      options.healthTimeoutMs ?? 10_000,
      options.healthPort,
      failedSha,
    )
    if (!health.ok) {
      return {
        ok: false,
        currentLink,
        previousReleaseDir,
        activeReleaseDir: previousReleaseDir,
        hooksSynced,
        error: health.error,
      }
    }
  }
  return {
    ok: true,
    currentLink,
    previousReleaseDir: priorCurrent,
    activeReleaseDir: previousReleaseDir,
    hooksSynced,
  }
}

export function listReleases(releasesRoot?: string): string[] {
  const dir = join(resolveDefaultReleasesRoot(releasesRoot), 'releases')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => !name.startsWith('.')).sort()
}
