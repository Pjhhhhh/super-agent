/** @author Pjh */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AccessMode } from '../contracts.ts'
import { resolveShortSocketDir } from '../paths.ts'
import {
  assertSafePathInput,
  canonicalizePath,
  collectSensitiveHardDenyDirs,
  collectSensitiveStateFiles,
  collectSensitiveWriteProtectedDirs,
  expandPathVariants,
} from '../workspace-guard.ts'

export { canonicalizePath as canonicalizeSandboxPath }

export const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec'

export interface SeatbeltProfileOptions {
  readonly accessMode: AccessMode
  readonly workspaceDir: string
  readonly repoCommonDir?: string
  readonly superAgentHome: string
  readonly authTokenPath?: string
  readonly adminTokenPath?: string
  readonly workerTokenPath?: string
  readonly extraWritableDirs?: readonly string[]
}

export interface SeatbeltProfile {
  readonly accessMode: AccessMode
  readonly workspaceDir: string
  readonly repoCommonDir: string | null
  readonly superAgentHome: string
  readonly authTokenPath: string
  readonly adminTokenPath?: string
  readonly workerTokenPath: string | null
  readonly writableRoots: readonly string[]
  readonly profileText: string
}

export interface CodexHostGuardOptions {
  readonly superAgentHome: string
  readonly authTokenPath?: string
  readonly adminTokenPath?: string
  readonly seatbeltProfileDir?: string
}

export interface CodexHostGuardProfile {
  readonly superAgentHome: string
  readonly authTokenPath: string
  readonly adminTokenPath: string
  readonly profileText: string
}

export interface SeatbeltSpawnOptions {
  readonly profile: SeatbeltProfile
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly stdio?: SpawnOptions['stdio']
  readonly detached?: boolean
  readonly sandboxExecPath?: string
}

export interface SeatbeltExecResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

function escapeSbplString(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error('Seatbelt 策略路径包含非法控制字符')
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)]
}

/**
 * 为受管 codex app-server 守护进程树生成宿主级单调只拒（deny-only）Seatbelt 策略：
 * 在 macOS XNU 嵌套沙箱语义下，父层显式 deny 对全部子进程及内部命令不可撤销。
 */
export function buildCodexHostGuardProfile(options: CodexHostGuardOptions): CodexHostGuardProfile {
  const superAgentHome = canonicalizePath(options.superAgentHome, 'superAgentHome')
  const rawAuthTokenPath = options.authTokenPath?.trim() || join(options.superAgentHome, 'auth.token')
  const authTokenPath = canonicalizePath(rawAuthTokenPath, 'authTokenPath')
  const rawAdminTokenPath = options.adminTokenPath?.trim() || join(options.superAgentHome, 'admin', 'admin.token')
  const adminTokenPath = canonicalizePath(rawAdminTokenPath, 'adminTokenPath')

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
  ]

  for (const file of collectSensitiveStateFiles({ homeDir: options.superAgentHome, authTokenPath: rawAuthTokenPath, adminTokenPath: rawAdminTokenPath })) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(file)}"))`)
  }

  for (const dir of collectSensitiveHardDenyDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  const protectedWriteDirs = collectSensitiveWriteProtectedDirs(
    options.superAgentHome,
    options.seatbeltProfileDir?.trim() ? [options.seatbeltProfileDir] : [],
  )
  for (const dir of protectedWriteDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`)
  }
  for (const variant of expandPathVariants(resolveShortSocketDir(options.superAgentHome), 'socketDir')) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(variant)}"))`)
  }
  lines.push('(deny file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/sa-[0-9]+-"))')
  lines.push('(deny file-read* file-write* (regex #"^/private/tmp/sa-[0-9]+-"))')

  return {
    superAgentHome,
    authTokenPath,
    adminTokenPath,
    profileText: `${lines.join('\n')}\n`,
  }
}

export function buildSeatbeltProfile(options: SeatbeltProfileOptions): SeatbeltProfile {
  const workspaceDir = canonicalizePath(options.workspaceDir, 'workspaceDir')
  const repoCommonDir = options.repoCommonDir?.trim()
    ? canonicalizePath(options.repoCommonDir, 'repoCommonDir')
    : null
  const superAgentHome = canonicalizePath(options.superAgentHome, 'superAgentHome')
  const rawAuthTokenPath = options.authTokenPath?.trim() || join(options.superAgentHome, 'auth.token')
  const authTokenPath = canonicalizePath(rawAuthTokenPath, 'authTokenPath')
  const rawAdminTokenPath = options.adminTokenPath?.trim() || join(options.superAgentHome, 'admin', 'admin.token')
  const adminTokenPath = canonicalizePath(rawAdminTokenPath, 'adminTokenPath')
  const workerTokenPath = options.workerTokenPath?.trim()
    ? canonicalizePath(options.workerTokenPath, 'workerTokenPath')
    : null

  const extraWritable = (options.extraWritableDirs ?? [])
    .filter(item => item.trim().length > 0)
    .map(item => canonicalizePath(item, 'extraWritableDir'))

  let writableRoots: string[]
  switch (options.accessMode) {
    case 'live_read':
      writableRoots = uniquePaths(extraWritable)
      break
    case 'exclusive_exec':
      writableRoots = uniquePaths(extraWritable)
      break
    case 'write':
      writableRoots = uniquePaths([
        workspaceDir,
        ...(repoCommonDir ? [repoCommonDir] : []),
        ...extraWritable,
      ])
      break
    default: {
      const _exhaustive: never = options.accessMode
      throw new Error(`未知 AccessMode: ${String(_exhaustive)}`)
    }
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$"))',
  ]

  for (const root of writableRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`)
  }
  lines.push('(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.org\\.chromium\\.Chromium\\.[^/]+"))')

  if (repoCommonDir) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(join(repoCommonDir, 'hooks'))}"))`)
  }
  lines.push(`(deny file-write* (subpath "${escapeSbplString(join(workspaceDir, '.git', 'hooks'))}"))`)

  for (const file of collectSensitiveStateFiles({ homeDir: options.superAgentHome, authTokenPath: rawAuthTokenPath, adminTokenPath: rawAdminTokenPath })) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(file)}"))`)
  }

  for (const dir of collectSensitiveHardDenyDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  for (const dir of collectSensitiveWriteProtectedDirs(options.superAgentHome)) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  for (const variant of expandPathVariants(join(options.superAgentHome, 'worker-tokens'), 'worker-tokens')) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(variant)}"))`)
  }

  if (workerTokenPath && workerTokenPath !== authTokenPath && workerTokenPath !== adminTokenPath) {
    lines.push(`(allow file-read* (literal "${escapeSbplString(workerTokenPath)}"))`)
  }

  for (const variant of expandPathVariants(rawAuthTokenPath, 'authTokenPath')) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(variant)}"))`)
  }
  for (const variant of expandPathVariants(rawAdminTokenPath, 'adminTokenPath')) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(variant)}"))`)
  }
  for (const dir of collectSensitiveHardDenyDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }
  for (const variant of expandPathVariants(resolveShortSocketDir(options.superAgentHome), 'socketDir')) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(variant)}"))`)
  }
  lines.push('(deny file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/sa-[0-9]+-"))')
  lines.push('(deny file-read* file-write* (regex #"^/private/tmp/sa-[0-9]+-"))')

  return {
    accessMode: options.accessMode,
    workspaceDir,
    repoCommonDir,
    superAgentHome,
    authTokenPath,
    adminTokenPath,
    workerTokenPath,
    writableRoots,
    profileText: `${lines.join('\n')}\n`,
  }
}

export function buildSandboxExecArgs(
  profileText: string,
  command: string,
  args: readonly string[] = [],
): string[] {
  const safeCommand = assertSafePathInput(command, 'command')
  return ['-p', profileText, safeCommand, ...args]
}

export function writeSeatbeltProfileFile(
  profileDir: string,
  assignmentId: string,
  generation: number,
  profile: SeatbeltProfile,
): string {
  const safeId = assignmentId.replace(/[^A-Za-z0-9._-]/g, '_')
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  chmodSync(profileDir, 0o700)
  const filePath = join(profileDir, `${safeId}-g${generation}.sb`)
  writeFileSync(filePath, profile.profileText, { mode: 0o600 })
  chmodSync(filePath, 0o600)
  return filePath
}

export function spawnWithSeatbelt(options: SeatbeltSpawnOptions): ChildProcess {
  const sandboxBin = options.sandboxExecPath ?? SANDBOX_EXEC_PATH
  const execArgs = buildSandboxExecArgs(options.profile.profileText, options.command, options.args ?? [])
  return spawn(sandboxBin, execArgs, {
    cwd: options.cwd ?? options.profile.workspaceDir,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'pipe',
    detached: options.detached ?? false,
  })
}

export function spawnWithCodexHostGuard(options: {
  readonly profile: CodexHostGuardProfile
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly stdio?: SpawnOptions['stdio']
  readonly detached?: boolean
  readonly sandboxExecPath?: string
}): ChildProcess {
  const sandboxBin = options.sandboxExecPath ?? SANDBOX_EXEC_PATH
  const execArgs = buildSandboxExecArgs(options.profile.profileText, options.command, options.args ?? [])
  return spawn(sandboxBin, execArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'pipe',
    detached: options.detached ?? false,
  })
}

export function execWithSeatbelt(
  options: Omit<SeatbeltSpawnOptions, 'stdio' | 'detached'> & { readonly timeoutMs?: number },
): Promise<SeatbeltExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawnWithSeatbelt({ ...options, stdio: ['ignore', 'pipe', 'pipe'], detached: false })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (err: Error | null, result?: SeatbeltExecResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (err) reject(err)
      else resolvePromise(result!)
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        finish(new Error(`sandbox-exec 执行超时 (${options.timeoutMs}ms)`))
      }, options.timeoutMs)
    }

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', err => finish(err))
    child.on('close', (code, signal) => {
      finish(null, {
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}
