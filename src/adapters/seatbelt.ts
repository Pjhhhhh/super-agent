/** @author Pjh */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { AccessMode } from '../contracts.ts'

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

function assertSafePathInput(rawPath: string, label: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error(`${label} 不能为空`)
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error(`${label} 包含非法控制字符，拒绝写入 Seatbelt 策略`)
  }
  return trimmed
}

export function canonicalizeSandboxPath(targetPath: string, label = '路径'): string {
  const abs = resolve(assertSafePathInput(targetPath, label))
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  const trailing: string[] = []
  let current = abs
  while (true) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      try {
        return join(realpathSync(current), ...trailing)
      } catch {
        return abs
      }
    }
  }
  return abs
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

function pathVariants(rawPath: string, label: string): string[] {
  const resolved = resolve(assertSafePathInput(rawPath, label))
  const canonical = canonicalizeSandboxPath(resolved, label)
  return uniquePaths([resolved, canonical])
}

function collectSensitiveStateFiles(
  superAgentHome: string,
  rawAuthTokenPath: string,
  rawAdminTokenPath: string,
): string[] {
  return uniquePaths([
    ...pathVariants(rawAuthTokenPath, 'authTokenPath'),
    ...pathVariants(rawAdminTokenPath, 'adminTokenPath'),
    ...pathVariants(join(superAgentHome, 'state.sqlite'), 'state.sqlite'),
    ...pathVariants(join(superAgentHome, 'state.sqlite-wal'), 'state.sqlite-wal'),
    ...pathVariants(join(superAgentHome, 'state.sqlite-shm'), 'state.sqlite-shm'),
    ...pathVariants(join(superAgentHome, 'daemon.json'), 'daemon.json'),
    ...pathVariants(join(superAgentHome, 'auto-route-policy.json'), 'auto-route-policy.json'),
    ...pathVariants(join(superAgentHome, 'worker-sessions.json'), 'worker-sessions.json'),
    ...pathVariants(join(superAgentHome, 'agy-app-endpoint.json'), 'agy-app-endpoint.json'),
  ])
}

function collectSensitiveStateDirs(superAgentHome: string): string[] {
  return uniquePaths([
    ...pathVariants(join(superAgentHome, 'admin'), 'admin'),
    ...pathVariants(join(superAgentHome, 'backups'), 'backups'),
  ])
}

/**
 * 为受管 codex app-server 守护进程树生成宿主级单调只拒（deny-only）Seatbelt 策略：
 * 在 macOS XNU 嵌套沙箱语义下，父层显式 deny 对全部子进程及内部命令不可撤销。
 */
export function buildCodexHostGuardProfile(options: CodexHostGuardOptions): CodexHostGuardProfile {
  const superAgentHome = canonicalizeSandboxPath(options.superAgentHome, 'superAgentHome')
  const rawAuthTokenPath = options.authTokenPath?.trim() || join(options.superAgentHome, 'auth.token')
  const authTokenPath = canonicalizeSandboxPath(rawAuthTokenPath, 'authTokenPath')
  const rawAdminTokenPath = options.adminTokenPath?.trim() || join(options.superAgentHome, 'admin', 'admin.token')
  const adminTokenPath = canonicalizeSandboxPath(rawAdminTokenPath, 'adminTokenPath')

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
  ]

  for (const file of collectSensitiveStateFiles(options.superAgentHome, rawAuthTokenPath, rawAdminTokenPath)) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(file)}"))`)
  }

  for (const dir of collectSensitiveStateDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  const protectedWriteDirs = uniquePaths([
    ...['worker-claims', 'worker-tokens', 'direct-turns', 'leases', 'logs', 'seatbelt'].flatMap(dirName =>
      pathVariants(join(options.superAgentHome, dirName), dirName),
    ),
    ...(options.seatbeltProfileDir?.trim()
      ? pathVariants(options.seatbeltProfileDir, 'seatbeltProfileDir')
      : []),
  ])
  for (const dir of protectedWriteDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  return {
    superAgentHome,
    authTokenPath,
    adminTokenPath,
    profileText: `${lines.join('\n')}\n`,
  }
}

export function buildSeatbeltProfile(options: SeatbeltProfileOptions): SeatbeltProfile {
  const workspaceDir = canonicalizeSandboxPath(options.workspaceDir, 'workspaceDir')
  const repoCommonDir = options.repoCommonDir?.trim()
    ? canonicalizeSandboxPath(options.repoCommonDir, 'repoCommonDir')
    : null
  const superAgentHome = canonicalizeSandboxPath(options.superAgentHome, 'superAgentHome')
  const rawAuthTokenPath = options.authTokenPath?.trim() || join(options.superAgentHome, 'auth.token')
  const authTokenPath = canonicalizeSandboxPath(rawAuthTokenPath, 'authTokenPath')
  const rawAdminTokenPath = options.adminTokenPath?.trim() || join(options.superAgentHome, 'admin', 'admin.token')
  const adminTokenPath = canonicalizeSandboxPath(rawAdminTokenPath, 'adminTokenPath')
  const workerTokenPath = options.workerTokenPath?.trim()
    ? canonicalizeSandboxPath(options.workerTokenPath, 'workerTokenPath')
    : null

  const extraWritable = (options.extraWritableDirs ?? [])
    .filter(item => item.trim().length > 0)
    .map(item => canonicalizeSandboxPath(item, 'extraWritableDir'))

  let writableRoots: string[]
  switch (options.accessMode) {
    case 'live_read':
      writableRoots = []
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
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  ]

  for (const root of writableRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`)
  }

  for (const file of collectSensitiveStateFiles(options.superAgentHome, rawAuthTokenPath, rawAdminTokenPath)) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(file)}"))`)
  }

  for (const dir of collectSensitiveStateDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

  for (const dirName of ['worker-claims', 'worker-tokens', 'leases', 'logs', 'seatbelt']) {
    for (const variant of pathVariants(join(options.superAgentHome, dirName), dirName)) {
      lines.push(`(deny file-write* (subpath "${escapeSbplString(variant)}"))`)
    }
  }

  for (const variant of pathVariants(join(options.superAgentHome, 'worker-tokens'), 'worker-tokens')) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(variant)}"))`)
  }

  if (workerTokenPath && workerTokenPath !== authTokenPath && workerTokenPath !== adminTokenPath) {
    lines.push(`(allow file-read* (literal "${escapeSbplString(workerTokenPath)}"))`)
  }

  for (const variant of pathVariants(rawAuthTokenPath, 'authTokenPath')) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(variant)}"))`)
  }
  for (const variant of pathVariants(rawAdminTokenPath, 'adminTokenPath')) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(variant)}"))`)
  }
  for (const dir of collectSensitiveStateDirs(options.superAgentHome)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(dir)}"))`)
  }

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
