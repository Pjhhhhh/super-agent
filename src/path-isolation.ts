/** @author Pjh */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'

export const SENSITIVE_STATE_FILE_NAMES = [
  'state.sqlite',
  'state.sqlite-wal',
  'state.sqlite-shm',
  'daemon.json',
  'auto-route-policy.json',
  'worker-sessions.json',
  'agy-app-endpoint.json',
  'cli-sessions.json',
  'settings.json',
] as const

export const SENSITIVE_HARD_DENY_DIR_NAMES = ['admin', 'backups'] as const
export const SENSITIVE_ISOLATED_DIR_NAMES = ['admin', 'backups', 'worker-claims', 'worker-tokens'] as const
export const SENSITIVE_WRITE_PROTECTED_DIR_NAMES = [
  'worker-claims',
  'worker-tokens',
  'direct-turns',
  'leases',
  'logs',
  'seatbelt',
] as const
export const SENSITIVE_READABLE_LOG_DIR_NAMES = ['leases', 'logs', 'seatbelt'] as const

export const SENSITIVE_STATE_TOKEN_PATTERN =
  /(?:^|[\\/\s"'])(?:auth\.token|admin\.token|state\.sqlite(?:-wal|-shm)?|direct-turns|worker-tokens|worker-claims|daemon\.json|agy-app-endpoint\.json|auto-route-policy\.json|worker-sessions\.json|cli-sessions\.json|(?:antigravity-cli|antigravity|super-agent|\.gemini|\.codex)[\\/]settings\.json)(?:$|[\\/\s"'])/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)]
}

export function assertSafePathInput(rawPath: string, label: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error(`${label} 不能为空`)
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error(`${label} 包含非法控制字符，拒绝写入 Seatbelt 策略`)
  }
  return trimmed
}

export function resolveCanonicalPath(
  rawPath: string,
  baseDir: string,
  options?: { readonly throwNonEnoent?: boolean },
): string {
  const trimmed = rawPath.trim()
  const abs = isAbsolute(trimmed) ? resolvePath(trimmed) : resolvePath(resolvePath(baseDir), trimmed)
  try {
    return realpathSync(abs)
  } catch (error) {
    if (options?.throwNonEnoent && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
  const trailing: string[] = []
  let current = abs
  while (true) {
    const parent = dirname(current)
    if (parent === current) return abs
    trailing.unshift(basename(current))
    current = parent
    if (options?.throwNonEnoent || existsSync(current)) {
      try {
        return join(realpathSync(current), ...trailing)
      } catch (error) {
        if (options?.throwNonEnoent && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
        if (!options?.throwNonEnoent) return abs
      }
    }
  }
}

export function canonicalizePath(targetPath: string, label = '路径'): string {
  const abs = resolvePath(assertSafePathInput(targetPath, label))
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

export function expandPathVariants(rawPath: string, label = '路径'): string[] {
  const resolved = resolvePath(assertSafePathInput(rawPath, label))
  const canonical = canonicalizePath(resolved, label)
  return uniquePaths([resolved, canonical])
}

export function isPathStrictlyInsideDir(targetPath: string, containerDir: string): boolean {
  const rel = relative(containerDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function isPathInsideOrEqual(targetPath: string, protectedPath: string): boolean {
  return targetPath === protectedPath || targetPath.startsWith(`${protectedPath}/`)
}

export function expandHomeVars(
  rawPath: string,
  superAgentHome: string,
  envOverlay: ReadonlyMap<string, string> | null = null,
  userHomeDir?: string,
): string {
  const userHome = userHomeDir ?? homedir()
  let out = rawPath
    .replace(/\$\{SUPER_AGENT_HOME\}/g, superAgentHome)
    .replace(/\$SUPER_AGENT_HOME\b/g, superAgentHome)
    .replace(/\$\{HOME\}/g, userHome)
    .replace(/\$HOME\b/g, userHome)
    .replace(/(^|[\s"'=:<>&|;(])~(?=\/|$|[\s"'<>|;&)])/g, `$1${userHome}`)
  if (envOverlay && envOverlay.size > 0) {
    out = out
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => (envOverlay.has(k) ? (envOverlay.get(k) ?? m) : m))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\b/g, (m, k: string) => (envOverlay.has(k) ? (envOverlay.get(k) ?? m) : m))
  }
  return out
}

export function collectSensitiveStateFiles(options: {
  readonly homeDir: string
  readonly authTokenPath?: string
  readonly adminTokenPath?: string
}): string[] {
  const authTokenPath = options.authTokenPath?.trim() || join(options.homeDir, 'auth.token')
  const adminTokenPath = options.adminTokenPath?.trim() || join(options.homeDir, 'admin', 'admin.token')
  return uniquePaths([
    ...expandPathVariants(authTokenPath, 'authTokenPath'),
    ...expandPathVariants(adminTokenPath, 'adminTokenPath'),
    ...SENSITIVE_STATE_FILE_NAMES.flatMap(name => expandPathVariants(join(options.homeDir, name), name)),
  ])
}

export function collectSensitiveHardDenyDirs(homeDir: string): string[] {
  return uniquePaths(SENSITIVE_HARD_DENY_DIR_NAMES.flatMap(name => expandPathVariants(join(homeDir, name), name)))
}

export function collectSensitiveIsolatedDirs(homeDir: string): string[] {
  return uniquePaths(SENSITIVE_ISOLATED_DIR_NAMES.flatMap(name => expandPathVariants(join(homeDir, name), name)))
}

export function collectSensitiveWriteProtectedDirs(homeDir: string, extraDirs: readonly string[] = []): string[] {
  return uniquePaths([
    ...SENSITIVE_WRITE_PROTECTED_DIR_NAMES.flatMap(name => expandPathVariants(join(homeDir, name), name)),
    ...extraDirs.filter(dir => dir.trim().length > 0).flatMap(dir => expandPathVariants(dir, 'extraProtectedDir')),
  ])
}

export function collectWorkerProtectedHomePaths(homeDir: string): string[] {
  return uniquePaths([
    resolveCanonicalPath(join(homeDir, 'auth.token'), homeDir),
    ...SENSITIVE_STATE_FILE_NAMES.map(name => resolveCanonicalPath(join(homeDir, name), homeDir)),
    resolveCanonicalPath(join(homeDir, 'worker-claims'), homeDir),
    resolveCanonicalPath(join(homeDir, 'direct-turns'), homeDir),
  ])
}

export function buildCodexSensitiveFilesystemMap(options: {
  readonly homeDir: string
  readonly authTokenPath: string
  readonly adminTokenPath?: string
  readonly workerTokenPath?: string | null
  readonly allowReadLogDirs?: boolean
}): Record<string, 'none' | 'read'> {
  const filesystem: Record<string, 'none' | 'read'> = {}
  for (const name of SENSITIVE_STATE_FILE_NAMES) {
    filesystem[canonicalizePath(join(options.homeDir, name), name)] = 'none'
  }
  const canonicalAuth = canonicalizePath(options.authTokenPath, 'authTokenPath')
  filesystem[canonicalAuth] = 'none'
  const canonicalAdmin = options.adminTokenPath?.trim()
    ? canonicalizePath(options.adminTokenPath, 'adminTokenPath')
    : null
  if (canonicalAdmin) {
    filesystem[canonicalAdmin] = 'none'
  }
  if (options.allowReadLogDirs) {
    for (const dirName of SENSITIVE_READABLE_LOG_DIR_NAMES) {
      filesystem[canonicalizePath(join(options.homeDir, dirName), dirName)] = 'read'
    }
  }
  for (const dirName of SENSITIVE_ISOLATED_DIR_NAMES) {
    filesystem[canonicalizePath(join(options.homeDir, dirName), dirName)] = 'none'
  }
  const canonicalWorker = options.workerTokenPath?.trim()
    ? canonicalizePath(options.workerTokenPath, 'workerTokenPath')
    : null
  if (canonicalWorker && canonicalWorker !== canonicalAuth && canonicalWorker !== canonicalAdmin) {
    filesystem[canonicalWorker] = 'read'
  }
  return filesystem
}

export function extractPatchTargetPaths(patchText: string): string[] {
  if (!patchText) return []
  const targets: string[] = []
  const regex = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$|^\*\*\*\s+Move\s+to:\s+(.+)$/gm
  let match = regex.exec(patchText)
  while (match !== null) {
    const target = (match[1] ?? match[2] ?? '').trim()
    if (target) targets.push(target)
    match = regex.exec(patchText)
  }
  return uniquePaths(targets)
}

const WRITE_OBJECT_PATH_KEYS = [
  'TargetFile',
  'Path',
  'file_path',
  'filePath',
  'TargetPath',
  'targetPath',
  'AbsolutePath',
  'path',
  'file',
  'notebook_path',
  'destination',
  'source',
] as const

const EXTRA_INSPECT_PATH_KEYS = [
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
  'DirPath',
  'RootDir',
  'File',
  'FilePath',
  'Directory',
  'directory',
  'cwd',
  'Cwd',
  'target',
  'target_file',
] as const

export function extractToolWriteTargetPaths(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName === 'ApplyPatch' || toolName === 'apply_patch') {
    const patchText = typeof args.patch === 'string' ? args.patch : (typeof args.input === 'string' ? args.input : '')
    return extractPatchTargetPaths(patchText)
  }
  const out = new Set<string>()
  for (const key of WRITE_OBJECT_PATH_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out.add(val.trim())
    }
  }
  for (const arr of [args.edits, args.Edits, args.files, args.ReplacementChunks]) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (!isRecord(item)) continue
      for (const key of WRITE_OBJECT_PATH_KEYS) {
        const val = item[key]
        if (typeof val === 'string' && val.trim().length > 0) {
          out.add(val.trim())
        }
      }
    }
  }
  if (Array.isArray(args.locations)) {
    for (const loc of args.locations) {
      if (isRecord(loc) && typeof loc.path === 'string' && loc.path.trim().length > 0) {
        out.add(loc.path.trim())
      }
    }
  }
  for (const rawPatch of [args.patch, args.input]) {
    if (typeof rawPatch === 'string' && /\*\*\*\s+(?:Add|Update|Delete)\s+File:/.test(rawPatch)) {
      for (const target of extractPatchTargetPaths(rawPatch)) out.add(target)
    }
  }
  return [...out]
}

export function extractAllToolTargetPaths(toolName: string, args: Record<string, unknown>): string[] {
  const out = new Set<string>(extractToolWriteTargetPaths(toolName, args))
  for (const key of EXTRA_INSPECT_PATH_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out.add(val.trim())
    }
  }
  return [...out]
}
