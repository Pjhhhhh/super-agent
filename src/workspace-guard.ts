import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, relative, resolve as resolvePath, sep } from 'node:path'
import { isNoWorkspace, type AccessMode, type GitDeliveryMode } from './contracts.ts'
import type { SuperAgentPaths } from './paths.ts'

export const RESIDENT_ROUTER_MCP_NAME = 'super-agent-router'

export const ALLOWED_ROUTER_TOOLS = new Set([
  'sa_submit',
  'sa_follow',
  'sa_status',
  'sa_read',
  'sa_control',
  'sa_resolve_attention',
  'sa_wait',
  'sa_subscribe',
  'sa_spawn_subtask',
  'sa_takeover',
  'sa_memory',
  'sa_diagnose',
  'sa_open_panel',
])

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
export const SENSITIVE_WRITE_PROTECTED_DIR_NAMES = ['worker-claims', 'worker-tokens', 'direct-turns', 'leases', 'logs', 'seatbelt'] as const
export const SENSITIVE_READABLE_LOG_DIR_NAMES = ['leases', 'logs', 'seatbelt'] as const

export const SENSITIVE_STATE_TOKEN_PATTERN = /(?:^|[\\/\s"'])(?:auth\.token|admin\.token|state\.sqlite(?:-wal|-shm)?|direct-turns|worker-tokens|worker-claims|daemon\.json|agy-app-endpoint\.json|auto-route-policy\.json|worker-sessions\.json|cli-sessions\.json|settings\.json)(?:$|[\\/\s"'])/i

const ROUTER_FORBIDDEN_FILE_TOOL_PATTERN = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|grep_search|find_by_name|read|grep|glob|ls|fetch)$/i
const ROUTER_WRITE_OR_SHELL_PATTERN = /(?:write_file|edit_file|write_to_file|replace_file_content|create_file|delete_file|move_file|run_command|apply_patch|\bbash\b|\bshell\b|\bexec_command\b|terminal)/i
const SA_POLICY_PATTERN = /(?:^|[^a-z0-9])sa_policy(?:$|[^a-z0-9])/i

const NON_EXEC_WRITE_TOOL_PATTERN = /(?:^|[^a-z0-9_])(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file)(?:[^a-z0-9_]|$)/i
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch'])
const WRITE_OR_EXEC_PATTERN = /(write|edit|delete|remove|create|patch|apply|exec|shell|bash|command|terminal|run_|mkdir|touch|chmod|chown|mv|rm)/i
const WORKER_TOOL_PATTERN = /(super-agent-worker|sa_worker_progress|sa_worker_attention|sa_worker_report)/i
const SUBAGENT_DELEGATION_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm)(?:[^a-z0-9_]|$)/i
const ALLOWED_WORKER_SUBAGENT_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents)(?:[^a-z0-9_]|$)/i
const READ_ONLY_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'branch'])
const FORBIDDEN_FIND_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls', '-files0-from',
])
const ALLOWED_FIND_SIMPLE_FLAGS = new Set([
  '-not', '!', '-a', '-and', '-o', '-or', '-print', '-print0', '-prune', '-empty',
])
const ALLOWED_SEARCH_LONG_FLAGS = new Set([
  '--line-number', '--ignore-case', '--fixed-strings', '--files-with-matches',
  '--count', '--only-matching', '--hidden', '--no-ignore', '--files',
])
const ALLOWED_NODE_TEST_EXT = /\.(?:js|mjs|cjs|ts|mts)$/i
const ALLOWED_GIT_DELIVERY_MODES = new Set<GitDeliveryMode>(['local_only', 'push_pr', 'auto_merge_authorized'])
const SAFE_GIT_REV_PATTERN = /^[A-Za-z0-9._^~/-]+$/
const SAFE_TEST_NAME_PATTERN = /^[A-Za-z0-9_.,:+\-*()[\]\s\u4e00-\u9fa5]+$/

export interface PermissionOption {
  readonly optionId: string
  readonly kind: string
}

export type AgyPermissionVerdict =
  | { readonly decision: 'allow'; readonly reason: string }
  | { readonly decision: 'deny'; readonly reason: string; readonly denialSummary: string }
  | {
      readonly decision: 'ask_attention'
      readonly prompt: string
      readonly optionIds: readonly string[]
      readonly denialSummary: string
    }

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

function collectNormalizedPathVariants(rawHome: string): string[] {
  const cleaned = rawHome.replace(/\\/g, '/').replace(/\/+$/, '')
  const variants = new Set<string>()
  if (cleaned) {
    variants.add(cleaned)
    variants.add(posix.normalize(cleaned))
  }
  try {
    const resolved = realpathSync(rawHome).replace(/\\/g, '/').replace(/\/+$/, '')
    if (resolved) variants.add(resolved)
  } catch {}
  return [...variants]
}

export function isPathStrictlyInsideDir(targetPath: string, containerDir: string): boolean {
  const rel = relative(containerDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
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

export function parsePermissionOptions(rawOptions: unknown): PermissionOption[] {
  if (!Array.isArray(rawOptions)) return []
  const result: PermissionOption[] = []
  for (const item of rawOptions) {
    const obj = asRecord(item)
    const optionId = typeof obj.optionId === 'string' && obj.optionId.trim() ? obj.optionId.trim() : ''
    if (!optionId) continue
    const kind = typeof obj.kind === 'string' ? obj.kind.toLowerCase() : ''
    result.push({ optionId, kind })
  }
  return result
}

export function selectPermissionOutcome(
  options: readonly PermissionOption[],
  allow: boolean,
): Record<string, unknown> {
  if (allow) {
    const chosen = options.find(opt => opt.kind === 'allow_once')
      ?? options.find(opt => opt.kind.includes('allow'))
    if (chosen) {
      return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }
  const rejected = options.find(opt => opt.kind.includes('reject') || opt.kind.includes('deny'))
  if (rejected) {
    return { outcome: { outcome: 'selected', optionId: rejected.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

function extractToolCallLocationPaths(toolCall: Record<string, unknown>): string[] {
  if (!Array.isArray(toolCall.locations)) return []
  return toolCall.locations
    .map(loc => asRecord(loc).path)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim())
}

function extractMergedToolInput(params: Record<string, unknown>, toolCall: Record<string, unknown>): Record<string, unknown> {
  return {
    ...asRecord(params.args),
    ...asRecord(params.rawInput),
    ...asRecord(toolCall.args),
    ...asRecord(toolCall.rawInput),
  }
}

function collectObjectPathFields(obj: Record<string, unknown>, out: Set<string>): void {
  for (const key of ['Path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'path', 'file', 'targetPath']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      out.add(val.trim())
    }
  }
}

function extractAllWriteTargetPaths(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  mergedInput: Record<string, unknown>,
): string[] {
  const out = new Set<string>()
  collectObjectPathFields(mergedInput, out)
  collectObjectPathFields(toolCall, out)
  collectObjectPathFields(params, out)
  for (const locPath of extractToolCallLocationPaths(toolCall)) {
    out.add(locPath)
  }
  for (const arr of [toolCall.content, params.content]) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      collectObjectPathFields(asRecord(item), out)
    }
  }
  for (const arr of [mergedInput.Edits, mergedInput.files, mergedInput.ReplacementChunks]) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      collectObjectPathFields(asRecord(item), out)
    }
  }
  return [...out]
}

function cloneWithoutWriteBodyFields(params: Record<string, unknown>): Record<string, unknown> {
  const bodyKeys = ['Content', 'CodeContent', 'content', 'ReplacementContent', 'TargetContent', 'old_string', 'new_string', 'Target', 'Replacement', 'oldText', 'newText']
  const stripChunkList = (items: readonly unknown[]): unknown[] => items.map(chunk => {
    if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) return chunk
    const copy: Record<string, unknown> = { ...asRecord(chunk) }
    for (const k of bodyKeys) {
      if (typeof copy[k] === 'string') {
        delete copy[k]
      } else if (k === 'content' && typeof copy[k] === 'object' && copy[k] !== null && !Array.isArray(copy[k])) {
        const nested: Record<string, unknown> = { ...asRecord(copy[k]) }
        for (const nk of ['text', 'oldText', 'newText', 'Content', 'content']) {
          if (typeof nested[nk] === 'string') delete nested[nk]
        }
        copy[k] = nested
      }
    }
    return copy
  })
  const stripBody = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...obj }
    for (const key of bodyKeys) {
      if (typeof out[key] === 'string') {
        delete out[key]
      } else if (key === 'content' && Array.isArray(out[key])) {
        out[key] = stripChunkList(out[key])
      }
    }
    if (Array.isArray(out.ReplacementChunks)) {
      out.ReplacementChunks = stripChunkList(out.ReplacementChunks)
    }
    if (Array.isArray(out.Edits)) {
      out.Edits = stripChunkList(out.Edits)
    }
    if (Array.isArray(out.files)) {
      out.files = stripChunkList(out.files)
    }
    return out
  }
  const cloned: Record<string, unknown> = stripBody(params)
  if (typeof params.toolCall === 'object' && params.toolCall !== null && !Array.isArray(params.toolCall)) {
    const tc = asRecord(params.toolCall)
    const tcClone = stripBody(tc)
    if (typeof tc.rawInput === 'object' && tc.rawInput !== null && !Array.isArray(tc.rawInput)) {
      tcClone.rawInput = stripBody(asRecord(tc.rawInput))
    }
    if (typeof tc.args === 'object' && tc.args !== null && !Array.isArray(tc.args)) {
      tcClone.args = stripBody(asRecord(tc.args))
    }
    cloned.toolCall = tcClone
  }
  if (typeof params.rawInput === 'object' && params.rawInput !== null && !Array.isArray(params.rawInput)) {
    cloned.rawInput = stripBody(asRecord(params.rawInput))
  }
  if (typeof params.args === 'object' && params.args !== null && !Array.isArray(params.args)) {
    cloned.args = stripBody(asRecord(params.args))
  }
  return cloned
}

function splitAndTokens(commandLine: string): string[][] | null {
  if (/[\n\r\0`$|;<>]/.test(commandLine)) return null
  const segments: string[][] = []
  let current: string[] = []
  let token = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < commandLine.length) {
        token += commandLine[++i]!
      } else {
        token += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\') return null
    if (ch === '&') {
      if (commandLine[i + 1] !== '&') return null
      if (inToken) {
        current.push(token)
        token = ''
        inToken = false
      }
      if (current.length === 0) return null
      segments.push(current)
      current = []
      i++
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        current.push(token)
        token = ''
        inToken = false
      }
      continue
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return null
    token += ch
    inToken = true
  }
  if (quote) return null
  if (inToken) current.push(token)
  if (current.length === 0) return null
  segments.push(current)
  return segments
}

function normalizeForPlatformPathCompare(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p
}

function resolveRealPathWithAncestors(rawPath: string, baseDir: string): string {
  const resolvedBase = resolvePath(baseDir)
  const target = isAbsolute(rawPath) ? resolvePath(rawPath) : resolvePath(resolvedBase, rawPath)
  let realTarget = target
  const missing: string[] = []
  let cursor = target
  while (true) {
    try {
      const resolvedCursor = realpathSync(cursor)
      realTarget = missing.length > 0 ? join(resolvedCursor, ...missing.reverse()) : resolvedCursor
      break
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) break
      missing.push(basename(cursor))
      cursor = parent
    }
  }
  return realTarget
}

function isTokenSafeInsideWorkspace(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.includes('\0')) return false
  if (rawArg === '.' || rawArg === './') return true
  const resolvedWs = resolvePath(workspaceDir)
  let realWs = resolvedWs
  try { realWs = realpathSync(resolvedWs) } catch {}
  const realTarget = resolveRealPathWithAncestors(rawArg, workspaceDir)
  return realTarget === realWs || realTarget.startsWith(realWs + sep)
}

function isRelativeSafeWorkspacePath(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.startsWith('/') || rawArg.startsWith('~') || rawArg.includes('..') || rawArg.includes('\0')) {
    return false
  }
  return isTokenSafeInsideWorkspace(rawArg, workspaceDir)
}

function isSafeGitRev(rawRev: string): boolean {
  if (!rawRev || rawRev.startsWith('-') || rawRev.startsWith('/') || rawRev.includes('..')) return false
  return SAFE_GIT_REV_PATTERN.test(rawRev)
}

function isAllowedTestNamePattern(pattern: string): boolean {
  if (!pattern || /(?:data:|file:)/i.test(pattern)) return false
  return SAFE_TEST_NAME_PATTERN.test(pattern)
}

function isInsideDotGitDir(realTarget: string, realWs: string): boolean {
  const gitDir = normalizeForPlatformPathCompare(join(realWs, '.git'))
  const target = normalizeForPlatformPathCompare(realTarget)
  return target === gitDir || target.startsWith(gitDir + sep)
}

function isDotGitRelativePath(rawArg: string, workspaceDir?: string): boolean {
  const normalized = posix.normalize(rawArg.replace(/\\/g, '/'))
  if (normalized.split('/').some(seg => seg.toLowerCase() === '.git')) return true
  if (workspaceDir && !isNoWorkspace(workspaceDir)) {
    const resolvedWs = resolvePath(workspaceDir)
    let realWs = resolvedWs
    try { realWs = realpathSync(resolvedWs) } catch {}
    const realTarget = resolveRealPathWithAncestors(rawArg, workspaceDir)
    if (isInsideDotGitDir(realTarget, realWs)) return true
  }
  return false
}

function isAllowedNodeTestArg(rawArg: string, workspaceDir: string): boolean {
  if (!isTokenSafeInsideWorkspace(rawArg, workspaceDir) || isDotGitRelativePath(rawArg, workspaceDir)) return false
  if (ALLOWED_NODE_TEST_EXT.test(rawArg)) return true
  const resolvedTarget = isAbsolute(rawArg) ? resolvePath(rawArg) : resolvePath(workspaceDir, rawArg)
  try {
    return statSync(resolvedTarget).isDirectory()
  } catch {
    return false
  }
}

function isSafeLocalScriptArg(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('\0') || /[*?[{]/.test(rawArg) || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.startsWith('/')) {
    return false
  }
  if (/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=[A-Za-z0-9._,:-]+)?$/.test(rawArg) || /^-[A-Za-z0-9]+$/.test(rawArg)) {
    return true
  }
  return !isDotGitRelativePath(rawArg, workspaceDir) && isRelativeSafeWorkspacePath(rawArg, workspaceDir)
}

function isAllowedGitSegment(args: readonly string[], workspaceDir: string): boolean {
  const sub = args[0] ?? ''
  const rest = args.slice(1)
  if (sub === 'status') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          /^-[sb]+$/.test(arg)
          || arg === '--short'
          || arg === '--branch'
          || arg === '--porcelain'
          || arg === '--untracked-files=all'
          || arg === '--untracked-files=normal'
          || arg === '--untracked-files=no'
        ) {
          continue
        }
        return false
      }
      if (!isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'diff') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '--stat'
          || arg === '--name-only'
          || arg === '--name-status'
          || arg === '--cached'
          || arg === '--staged'
          || arg === '--numstat'
          || arg === '--check'
          || /^-U\d+$/.test(arg)
        ) {
          continue
        }
        return false
      }
      if (!sawDoubleDash && !arg.includes('/') && !arg.includes(':') && isSafeGitRev(arg)) {
        continue
      }
      if (!isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'branch') {
    for (const arg of rest) {
      if (
        arg === '--show-current'
        || arg === '-a'
        || arg === '--all'
        || arg === '-l'
        || arg === '--list'
        || arg === '-v'
        || arg === '-vv'
      ) {
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'log') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (
        arg === '--oneline'
        || arg === '--stat'
        || arg === '--name-only'
        || arg === '--name-status'
        || arg === '--decorate'
        || arg === '--no-merges'
        || /^-[1-9]\d*$/.test(arg)
      ) {
        continue
      }
      if (arg === '-n') {
        const next = rest[i + 1] ?? ''
        if (!/^[1-9]\d*$/.test(next)) return false
        i++
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'show') {
    let targetCount = 0
    for (const arg of rest) {
      if (arg === '--stat' || arg === '--name-only' || arg === '--name-status') continue
      if (arg.startsWith('-')) return false
      targetCount += 1
      if (targetCount > 1) return false
      const colonIdx = arg.indexOf(':')
      if (colonIdx >= 0) {
        const revPart = arg.slice(0, colonIdx)
        const pathPart = arg.slice(colonIdx + 1)
        if (!isSafeGitRev(revPart) || !isRelativeSafeWorkspacePath(pathPart, workspaceDir)) return false
      } else if (!isSafeGitRev(arg)) {
        return false
      }
    }
    return true
  }
  if (sub === 'rev-parse') {
    if (rest.length === 0) return false
    for (const arg of rest) {
      if (
        arg === '--short'
        || arg === '--verify'
        || arg === '--abbrev-ref'
        || arg === '--show-toplevel'
        || arg === 'HEAD'
      ) {
        continue
      }
      return false
    }
    return true
  }
  if (sub === 'add') {
    if (rest.length === 0) return false
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (arg === '-u' || arg === '-A' || arg === '--all') continue
        return false
      }
      if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
    }
    return true
  }
  if (sub === 'commit') {
    if (rest.length === 0) return false
    let msgCount = 0
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (arg === '-a') continue
      if (arg === '-m' || arg === '-am') {
        const next = rest[i + 1] ?? ''
        if (!next.length) return false
        msgCount += 1
        i++
        continue
      }
      return false
    }
    return msgCount >= 1
  }
  return false
}

function isSafeReadOnlyPathArg(rawArg: string, workspaceDir: string): boolean {
  if (
    !rawArg
    || rawArg.includes('\0')
    || rawArg.includes('..')
    || rawArg.startsWith('~')
    || rawArg.startsWith('-')
    || /[*?[{]/.test(rawArg)
  ) {
    return false
  }
  return isTokenSafeInsideWorkspace(rawArg, workspaceDir)
}

function isAllowedReadOnlySegment(tokens: readonly string[], workspaceDir: string): boolean {
  const cmd = tokens[0] ?? ''
  const rest = tokens.slice(1)
  if ((cmd === 'node' || cmd === 'npm') && rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version')) {
    return true
  }
  if (cmd === 'python3' && rest.length === 1 && (rest[0] === '-V' || rest[0] === '--version')) {
    return true
  }
  if (cmd === 'pwd') {
    return rest.length === 0 || (rest.length === 1 && (rest[0] === '-L' || rest[0] === '-P'))
  }
  if (cmd === 'ls') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (/^-[1alhFRrtSdCGp@]+$/.test(arg) || arg === '--color=never' || arg === '--color=auto') {
          continue
        }
        return false
      }
      if (!isSafeReadOnlyPathArg(arg, workspaceDir)) return false
    }
    return true
  }
  if (cmd === 'find') {
    let idx = 0
    while (idx < rest.length) {
      const arg = rest[idx]!
      if (arg.startsWith('-') || arg === '!') break
      if (/[*?[]/.test(arg) || !isTokenSafeInsideWorkspace(arg, workspaceDir)) return false
      idx++
    }
    while (idx < rest.length) {
      const arg = rest[idx]!
      const lower = arg.toLowerCase()
      if (FORBIDDEN_FIND_FLAGS.has(lower)) return false
      if (lower === '-maxdepth' || lower === '-mindepth') {
        const next = rest[idx + 1] ?? ''
        if (!/^\d+$/.test(next)) return false
        idx += 2
        continue
      }
      if (lower === '-type') {
        const next = rest[idx + 1] ?? ''
        if (!/^[fdl]$/.test(next)) return false
        idx += 2
        continue
      }
      if (lower === '-name' || lower === '-iname' || lower === '-path' || lower === '-ipath') {
        const next = rest[idx + 1] ?? ''
        if (!next || next.includes('\0')) return false
        idx += 2
        continue
      }
      if (ALLOWED_FIND_SIMPLE_FLAGS.has(lower)) {
        idx++
        continue
      }
      return false
    }
    return true
  }
  if (cmd === 'cat' || cmd === 'head' || cmd === 'tail' || cmd === 'wc') {
    let sawDoubleDash = false
    let pathCount = 0
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (cmd === 'cat') {
          if (/^-[nbsetv]+$/.test(arg)) continue
          return false
        }
        if (cmd === 'wc') {
          if (/^-[lwcLm]+$/.test(arg)) continue
          return false
        }
        if (arg === '-n' || arg === '-c') {
          const next = rest[i + 1] ?? ''
          if (!/^\d+$/.test(next)) return false
          i++
          continue
        }
        if (/^-[1-9]\d*$/.test(arg) || arg === '-q' || arg === '-v') continue
        return false
      }
      if (!isSafeReadOnlyPathArg(arg, workspaceDir)) return false
      pathCount++
    }
    return pathCount >= 1
  }
  if (cmd === 'grep' || cmd === 'rg') {
    let sawDoubleDash = false
    let hasExplicitPattern = false
    let hasFilesFlag = false
    const positionals: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '-f'
          || arg === '--file'
          || arg.startsWith('--file=')
          || arg === '--pre'
          || arg.startsWith('--pre=')
          || arg === '--pre-glob'
          || arg.startsWith('--pre-glob=')
        ) {
          return false
        }
        if (arg === '-e') {
          const next = rest[i + 1] ?? ''
          if (!next || next.includes('\0')) return false
          hasExplicitPattern = true
          i++
          continue
        }
        if (arg === '-g' || arg === '--glob') {
          const next = rest[i + 1] ?? ''
          if (!next || next.includes('\0') || next.includes('..') || next.startsWith('/') || next.startsWith('~')) return false
          i++
          continue
        }
        if (arg.startsWith('--glob=')) {
          const value = arg.slice('--glob='.length)
          if (!value || value.includes('\0') || value.includes('..') || value.startsWith('/') || value.startsWith('~')) return false
          continue
        }
        if (arg === '-A' || arg === '-B' || arg === '-C' || arg === '-m') {
          const next = rest[i + 1] ?? ''
          if (!/^\d+$/.test(next)) return false
          i++
          continue
        }
        if (arg.startsWith('--max-count=')) {
          if (!/^\d+$/.test(arg.slice('--max-count='.length))) return false
          continue
        }
        if (arg === '-t') {
          const next = rest[i + 1] ?? ''
          if (!/^[a-z0-9]+$/i.test(next)) return false
          i++
          continue
        }
        if (arg.startsWith('--type=')) {
          if (!/^[a-z0-9]+$/i.test(arg.slice('--type='.length))) return false
          continue
        }
        if (arg === '--files') {
          hasFilesFlag = true
          continue
        }
        if (/^-[inIrHnEFPvcoqlwU]+$/.test(arg) || ALLOWED_SEARCH_LONG_FLAGS.has(arg)) {
          continue
        }
        return false
      }
      positionals.push(arg)
    }
    const pathArgs = hasExplicitPattern || (cmd === 'rg' && hasFilesFlag) ? positionals : positionals.slice(1)
    if (!hasExplicitPattern && !(cmd === 'rg' && hasFilesFlag) && positionals.length < 1) return false
    if (!(cmd === 'rg' && hasFilesFlag) && pathArgs.length < 1) return false
    return pathArgs.every(p => isSafeReadOnlyPathArg(p, workspaceDir))
  }
  if (cmd === 'git') {
    const sub = rest[0] ?? ''
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
    return isAllowedGitSegment(rest, workspaceDir)
  }
  return false
}

export function isScopedReadOnlyWorkspaceCommandAllowed(
  commandLine: string,
  workspaceDir: string,
): boolean {
  if (!workspaceDir || isNoWorkspace(workspaceDir)) return false
  if (/[\n\r\0]/.test(commandLine)) return false
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  const segments = splitAndTokens(trimmed)
  if (!segments || segments.length === 0) return false
  return segments.every(tokens => isAllowedReadOnlySegment(tokens, workspaceDir))
}

export function isScopedLocalWorktreeCommandAllowed(
  commandLine: string,
  workspaceDir: string,
  accessMode: AccessMode,
  gitDeliveryMode?: GitDeliveryMode,
): boolean {
  if (accessMode !== 'write' || !workspaceDir || isNoWorkspace(workspaceDir)) return false
  if (gitDeliveryMode !== undefined && !ALLOWED_GIT_DELIVERY_MODES.has(gitDeliveryMode)) return false
  if (/[\n\r\0]/.test(commandLine)) return false
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  const segments = splitAndTokens(trimmed)
  if (!segments || segments.length === 0) return false
  for (const tokens of segments) {
    if (isAllowedReadOnlySegment(tokens, workspaceDir)) continue
    const cmd = tokens[0] ?? ''
    const rest = tokens.slice(1)
    if (cmd === 'npm') {
      const isExactTest = rest.length === 1 && rest[0] === 'test'
      const isExactRun = rest.length === 2 && rest[0] === 'run' && (rest[1] === 'test' || rest[1] === 'typecheck')
      if (!isExactTest && !isExactRun) return false
      continue
    }
    if (cmd === 'node') {
      if (rest.length < 1) return false
      if (rest[0] === '--test') {
        for (let i = 1; i < rest.length; i++) {
          const arg = rest[i]!
          if (arg === '--test-only') continue
          if (arg.startsWith('--test-concurrency=')) {
            if (!/^[1-9]\d*$/.test(arg.slice('--test-concurrency='.length))) return false
            continue
          }
          if (arg.startsWith('--test-name-pattern=')) {
            if (!isAllowedTestNamePattern(arg.slice('--test-name-pattern='.length))) return false
            continue
          }
          if (arg === '--test-name-pattern') {
            const pattern = rest[i + 1] ?? ''
            if (!isAllowedTestNamePattern(pattern)) return false
            i++
            continue
          }
          if (arg.startsWith('-')) return false
          if (!isAllowedNodeTestArg(arg, workspaceDir)) return false
        }
        continue
      }
      const script = rest[0]!
      if (
        script.startsWith('-')
        || !/\.(?:js|mjs|cjs)$/i.test(script)
        || /[*?[{]/.test(script)
        || isDotGitRelativePath(script, workspaceDir)
        || !isRelativeSafeWorkspacePath(script, workspaceDir)
        || !rest.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (cmd === 'python3') {
      if (rest.length >= 2 && rest[0] === '-m' && rest[1] === 'unittest') {
        for (let i = 2; i < rest.length; i++) {
          const arg = rest[i]!
          if (arg === '-v' || arg === 'discover') continue
          if (arg === '-s') {
            const dirArg = rest[i + 1] ?? ''
            if (isDotGitRelativePath(dirArg, workspaceDir) || !isRelativeSafeWorkspacePath(dirArg, workspaceDir)) return false
            i++
            continue
          }
          if (arg === '-p') {
            const pat = rest[i + 1] ?? ''
            if (!pat || pat.includes('/') || pat.includes('\\') || pat.includes('..') || !pat.endsWith('.py')) return false
            i++
            continue
          }
          if (arg.startsWith('-')) return false
          if (!/\.py$/i.test(arg) || isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        }
        continue
      }
      const pyScript = rest[0] ?? ''
      if (
        rest.length < 1
        || pyScript.startsWith('-')
        || !/\.py$/i.test(pyScript)
        || /[*?[{]/.test(pyScript)
        || isDotGitRelativePath(pyScript, workspaceDir)
        || !isRelativeSafeWorkspacePath(pyScript, workspaceDir)
        || !rest.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (
      cmd.startsWith('./')
      && /\.(?:js|mjs|cjs|py)$/i.test(cmd)
      && !/[*?[{]/.test(cmd)
      && !isDotGitRelativePath(cmd, workspaceDir)
      && isRelativeSafeWorkspacePath(cmd, workspaceDir)
      && rest.every(a => isSafeLocalScriptArg(a, workspaceDir))
    ) {
      continue
    }
    if (cmd === 'mkdir') {
      let pathCount = 0
      for (const arg of rest) {
        if (arg === '-p' || arg === '-v' || arg === '-pv' || arg === '-vp') continue
        if (arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (cmd === 'chmod') {
      if (rest.length < 2) return false
      const mode = rest[0]!
      if (!new Set(['+x', 'u+x', 'a+x', '755', '0755']).has(mode)) return false
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
      }
      continue
    }
    if (cmd === 'rmdir') {
      let pathCount = 0
      for (const arg of rest) {
        if (arg === '-p' || arg === '-pv') continue
        if (arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (cmd === 'mv') {
      const paths: string[] = []
      let sawDoubleDash = false
      for (const arg of rest) {
        if (!sawDoubleDash && arg === '--') {
          sawDoubleDash = true
          continue
        }
        if (!sawDoubleDash && arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        paths.push(arg)
      }
      if (paths.length !== 2) return false
      continue
    }
    if (cmd === 'git') {
      if (!isAllowedGitSegment(rest, workspaceDir)) return false
      continue
    }
    return false
  }
  return true
}

export function isReadOnlyPermissionAllowed(params: Record<string, unknown>): boolean {
  const toolCall = asRecord(params.toolCall)
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase().trim() : ''
  const title = typeof toolCall.title === 'string' ? toolCall.title : ''
  const name = firstNonEmptyString(toolCall.name, params.toolName)
  const combinedLabel = `${name} ${title}`.trim()

  if (SUBAGENT_DELEGATION_TOOL_PATTERN.test(combinedLabel)) {
    return false
  }
  if (WORKER_TOOL_PATTERN.test(combinedLabel)) {
    return true
  }
  if (READ_ONLY_KINDS.has(kind) && !WRITE_OR_EXEC_PATTERN.test(combinedLabel)) {
    return true
  }
  return false
}

function expandRuntimeHome(raw: string, homeDir: string, effectiveHome: string): string {
  return raw
    .replace(/\$\{SUPER_AGENT_HOME\}/g, homeDir)
    .replace(/\$SUPER_AGENT_HOME\b/g, homeDir)
    .replace(/\$\{HOME\}/g, effectiveHome)
    .replace(/\$HOME\b/g, effectiveHome)
    .replace(/(^|["'\s=:])~(?=\/|$|["'\s:])/g, `$1${effectiveHome}`)
}

function resolveRealTargetPath(
  rawPath: string,
  workspaceDir: string,
  homeDir: string,
  effectiveHome: string,
): string {
  const expanded = expandRuntimeHome(rawPath.trim(), homeDir, effectiveHome)
  const baseDir = !isNoWorkspace(workspaceDir) ? workspaceDir : effectiveHome
  return resolveRealPathWithAncestors(expanded, baseDir)
}

function isPathInsideWorkspace(
  rawPath: string,
  workspaceDir: string,
  homeDir: string,
  effectiveHome: string,
): boolean {
  if (!rawPath || isNoWorkspace(workspaceDir)) return false
  const resolvedWs = resolvePath(workspaceDir)
  let realWs = resolvedWs
  try { realWs = realpathSync(resolvedWs) } catch {}
  const normWs = normalizeForPlatformPathCompare(realWs)
  const normTarget = normalizeForPlatformPathCompare(resolveRealTargetPath(rawPath, workspaceDir, homeDir, effectiveHome))
  return normTarget === normWs || normTarget.startsWith(normWs + sep)
}

function isWritablePathInsideWorkspace(
  rawPath: string,
  workspaceDir: string,
  homeDir: string,
  effectiveHome: string,
): boolean {
  if (!isPathInsideWorkspace(rawPath, workspaceDir, homeDir, effectiveHome)) return false
  const resolvedWs = resolvePath(workspaceDir)
  let realWs = resolvedWs
  try { realWs = realpathSync(resolvedWs) } catch {}
  const realTarget = resolveRealTargetPath(rawPath, workspaceDir, homeDir, effectiveHome)
  return !isInsideDotGitDir(realTarget, realWs)
}

function stripSafeWorkspaceReferences(
  input: string,
  workspaceDir: string,
  homeDir: string,
  effectiveHome: string,
): string {
  if (!workspaceDir || isNoWorkspace(workspaceDir)) return input
  const variants = expandPathVariants(workspaceDir, 'workspaceDir').sort((a, b) => b.length - a.length)
  let out = input
  for (const wsVariant of variants) {
    if (!wsVariant) continue
    let result = ''
    let cursor = 0
    while (cursor < out.length) {
      const idx = out.indexOf(wsVariant, cursor)
      if (idx === -1) {
        result += out.slice(cursor)
        break
      }
      const beforeChar = idx > 0 ? out[idx - 1]! : ''
      const afterStart = idx + wsVariant.length
      const boundaryOk = !beforeChar || /["'\s=,;:([{\\]/.test(beforeChar)
      if (!boundaryOk) {
        result += out.slice(cursor, afterStart)
        cursor = afterStart
        continue
      }
      const restSlice = out.slice(afterStart)
      const tailMatch = /^['"]?(?:[/\\][^\s"'`,;)}\]]*)?/.exec(restSlice)
      const rawTail = tailMatch ? tailMatch[0]! : ''
      const hasTraversal = /%2e/i.test(rawTail) || /(?:^|[/\\'"])\.\.(?:$|[/\\'"])/.test(rawTail)
      const cleanedTail = rawTail.replace(/['"]/g, '')
      const candidatePath = `${wsVariant}${cleanedTail}`
      const isSafeTail = !hasTraversal
        && (cleanedTail === '' || cleanedTail.startsWith('/') || cleanedTail.startsWith('\\'))
        && isPathInsideWorkspace(candidatePath, workspaceDir, homeDir, effectiveHome)
      if (isSafeTail) {
        result += out.slice(cursor, idx)
        result += '<SA_WS>'
        const tailKeep = rawTail.startsWith("'") || rawTail.startsWith('"') ? rawTail[0]! : ''
        result += tailKeep
        cursor = afterStart + rawTail.length
      } else {
        result += out.slice(cursor, afterStart)
        cursor = afterStart
      }
    }
    out = result
  }
  return out
}

function touchesSensitiveStatePath(input: {
  readonly serializedParams: string
  readonly ownWorkerTokenPath: string
  readonly workspaceDir: string
  readonly params: Record<string, unknown>
  readonly paths: SuperAgentPaths
  readonly effectiveHome: string
}): boolean {
  const { homeDir } = input.paths
  let sanitized = expandRuntimeHome(input.serializedParams, homeDir, input.effectiveHome)
  for (const ownVariant of expandPathVariants(input.ownWorkerTokenPath, 'workerTokenPath')) {
    sanitized = sanitized.split(ownVariant).join('')
  }
  const protectedPaths = [
    ...collectSensitiveStateFiles({
      homeDir,
      authTokenPath: input.paths.authTokenPath,
      adminTokenPath: input.paths.adminTokenPath,
    }),
    ...collectSensitiveIsolatedDirs(homeDir),
    input.paths.adminDir,
    input.paths.backupsDir,
    input.paths.dbPath,
    input.paths.daemonInfoPath,
    input.paths.autoRoutePolicyPath,
    input.paths.workerSessionsPath,
    input.paths.agyAppEndpointPath,
    input.paths.workerClaimsDir,
    input.paths.workerTokenDir,
    join(homeDir, 'direct-turns'),
  ]
  const protectedRealVariants = uniquePaths(protectedPaths.flatMap(p => expandPathVariants(p, 'protectedPath')))
  const homeRealVariants = expandPathVariants(homeDir, 'homeDir')
  for (const variant of protectedRealVariants) {
    if (sanitized.includes(variant)) return true
  }
  if (input.workspaceDir) {
    const toolCall = asRecord(input.params.toolCall)
    const mergedInput = extractMergedToolInput(input.params, toolCall)
    const candidates = [
      ...extractAllWriteTargetPaths(input.params, toolCall, mergedInput),
      mergedInput.DirectoryPath, mergedInput.SearchPath, mergedInput.Directory, mergedInput.File,
      mergedInput.cwd, mergedInput.Cwd,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    for (const candidate of candidates) {
      const realTarget = resolveRealTargetPath(candidate, input.workspaceDir, homeDir, input.effectiveHome)
      if (protectedRealVariants.some(v => realTarget === v || realTarget.startsWith(v + sep))) {
        return true
      }
      if (homeRealVariants.some(hv => realTarget === hv || hv.startsWith(realTarget + sep))) {
        return true
      }
    }
  }
  let sanitizedForWsStrip = sanitized
  if (input.workspaceDir && !isNoWorkspace(input.workspaceDir)) {
    const toolCall = asRecord(input.params.toolCall)
    const mergedInput = extractMergedToolInput(input.params, toolCall)
    const toolName = firstNonEmptyString(toolCall.name, input.params.toolName)
    const toolTitle = firstNonEmptyString(toolCall.title)
    const toolKind = firstNonEmptyString(toolCall.kind).toLowerCase()
    const isExecTool = /(exec|shell|bash|command|terminal)/i.test(`${toolKind} ${toolName} ${toolTitle}`)
    const isPatchTool = /(?:^|[^a-z0-9_])apply_patch(?:[^a-z0-9_]|$)/i.test(`${toolName} ${toolTitle}`)
    const isWriteTool = !isPatchTool && (
      toolKind === 'edit'
      || toolKind === 'write'
      || NON_EXEC_WRITE_TOOL_PATTERN.test(toolName)
      || NON_EXEC_WRITE_TOOL_PATTERN.test(toolTitle)
    )
    const hasCommandLine = typeof mergedInput.CommandLine === 'string' || typeof mergedInput.command === 'string' || typeof mergedInput.cmd === 'string'
    const writeCandidates = extractAllWriteTargetPaths(input.params, toolCall, mergedInput)
    if (
      !isExecTool
      && !hasCommandLine
      && isWriteTool
      && writeCandidates.length > 0
      && writeCandidates.every(p => isPathInsideWorkspace(p, input.workspaceDir, homeDir, input.effectiveHome))
    ) {
      sanitizedForWsStrip = expandRuntimeHome(JSON.stringify(cloneWithoutWriteBodyFields(input.params)), homeDir, input.effectiveHome)
      for (const ownVariant of expandPathVariants(input.ownWorkerTokenPath, 'workerTokenPath')) {
        sanitizedForWsStrip = sanitizedForWsStrip.split(ownVariant).join('')
      }
    }
  }
  const withoutWorkspace = input.workspaceDir && !isNoWorkspace(input.workspaceDir)
    ? stripSafeWorkspaceReferences(sanitizedForWsStrip, input.workspaceDir, homeDir, input.effectiveHome)
    : sanitizedForWsStrip
  for (const hv of homeRealVariants) {
    if (withoutWorkspace.includes(hv)) return true
  }
  if (SENSITIVE_STATE_TOKEN_PATTERN.test(sanitizedForWsStrip)) {
    return true
  }
  return false
}

export function evaluateAgyWorkerPermission(input: {
  readonly params: Record<string, unknown>
  readonly workspaceDir: string
  readonly accessMode: AccessMode
  readonly gitDeliveryMode?: GitDeliveryMode
  readonly allowSubagents?: boolean
  readonly workerTokenPath: string
  readonly paths: SuperAgentPaths
  readonly effectiveHome: string
  readonly hasAttentionBridge: boolean
}): AgyPermissionVerdict {
  const { params, workspaceDir, accessMode, paths, effectiveHome } = input
  const serialized = JSON.stringify(params)
  const touchesSensitive = touchesSensitiveStatePath({
    serializedParams: serialized,
    ownWorkerTokenPath: input.workerTokenPath,
    workspaceDir,
    params,
    paths,
    effectiveHome,
  })
  const readOnlyMode = isNoWorkspace(workspaceDir) || accessMode === 'live_read'
  const options = parsePermissionOptions(params.options)
  const toolCall = asRecord(params.toolCall)
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase().trim() : ''
  const title = typeof toolCall.title === 'string' ? toolCall.title : ''
  const name = firstNonEmptyString(toolCall.name, params.toolName)
  const combinedLabel = `${name} ${title}`.trim()
  const mergedInput = extractMergedToolInput(params, toolCall)
  const isExecCommand = /(exec|shell|bash|command|terminal)/i.test(`${kind} ${combinedLabel}`)
  const cmdLine = firstNonEmptyString(mergedInput.CommandLine, mergedInput.command, mergedInput.cmd)
  const isSubagentTool = SUBAGENT_DELEGATION_TOOL_PATTERN.test(combinedLabel)
  const subagentAllowed = isSubagentTool
    && input.allowSubagents === true
    && !touchesSensitive
    && ALLOWED_WORKER_SUBAGENT_TOOL_PATTERN.test(combinedLabel)
  const writePathCandidates = extractAllWriteTargetPaths(params, toolCall, mergedInput)
  const rawPath = writePathCandidates[0] ?? ''
  const isPatchTool = /(?:^|[^a-z0-9_])apply_patch(?:[^a-z0-9_]|$)/i.test(combinedLabel)
  const isKnownWriteTool = NON_EXEC_WRITE_TOOL_PATTERN.test(combinedLabel)
  const isWriteToolCall = !isExecCommand && !isPatchTool && (kind === 'edit' || kind === 'write' || isKnownWriteTool)
  const touchesOutOfWorkspaceWrite = isWriteToolCall && !isNoWorkspace(workspaceDir) && writePathCandidates.some(
    p => /%2e/i.test(p) || !isPathInsideWorkspace(p, workspaceDir, paths.homeDir, effectiveHome),
  )
  const touchesDotGitWrite = !isExecCommand && writePathCandidates.some(
    p => isPathInsideWorkspace(p, workspaceDir, paths.homeDir, effectiveHome)
      && !isWritablePathInsideWorkspace(p, workspaceDir, paths.homeDir, effectiveHome),
  )
  const hasUnsupportedShellSyntax = isExecCommand && Boolean(cmdLine) && (
    /(?:[|;><`\r\n]|[$]\()/.test(cmdLine) || /(?:^|[^&])&(?:[^&]|$)/.test(cmdLine)
  )

  const targetHint = rawPath ? ` ${rawPath}` : (cmdLine ? ` ${cmdLine.slice(0, 80)}` : '')
  const makeDeny = (reason: string): AgyPermissionVerdict => ({
    decision: 'deny',
    reason,
    denialSummary: `权限拒绝(${combinedLabel || kind || 'unknown'}${targetHint}): ${reason}`,
  })

  if (!touchesSensitive && !touchesOutOfWorkspaceWrite && (!isSubagentTool || subagentAllowed)) {
    if (subagentAllowed) {
      return { decision: 'allow', reason: '已显式授权调用内部子代理工具' }
    }
    if (isReadOnlyPermissionAllowed(params)) {
      return { decision: 'allow', reason: '只读工具或 Worker 回调工具已放行' }
    }
    if (
      isExecCommand
      && cmdLine
      && !isNoWorkspace(workspaceDir)
      && isScopedReadOnlyWorkspaceCommandAllowed(cmdLine, workspaceDir)
    ) {
      return { decision: 'allow', reason: '工作区内只读检查命令已放行' }
    }
    if (!readOnlyMode) {
      if (
        isExecCommand
        && cmdLine
        && isScopedLocalWorktreeCommandAllowed(cmdLine, workspaceDir, accessMode, input.gitDeliveryMode ?? 'local_only')
      ) {
        return { decision: 'allow', reason: '工作树本地命令已放行' }
      }
      if (
        !isExecCommand
        && !cmdLine
        && !isPatchTool
        && (kind === 'edit' || kind === 'write' || isKnownWriteTool)
        && writePathCandidates.length > 0
        && writePathCandidates.every(p => isWritablePathInsideWorkspace(p, workspaceDir, paths.homeDir, effectiveHome))
      ) {
        return { decision: 'allow', reason: '工作树安全写入已放行' }
      }
      if (!touchesDotGitWrite && !hasUnsupportedShellSyntax && input.hasAttentionBridge) {
        const fallbackReason = '未在工作树授权白名单内或用户拒绝审批'
        return {
          decision: 'ask_attention',
          prompt: `AGY CLI 请求操作权限 (${combinedLabel || kind || 'unknown'})${rawPath ? `: ${rawPath}` : ''}`,
          optionIds: options.map(o => o.optionId),
          denialSummary: `权限拒绝(${combinedLabel || kind || 'unknown'}${targetHint}): ${fallbackReason}`,
        }
      }
    }
  }

  const reason = touchesSensitive
    ? '触碰受保护路径或工作区边界外目标'
    : touchesOutOfWorkspaceWrite
      ? '禁止写入工作区边界外目标或包含目录穿越的路径'
      : touchesDotGitWrite
      ? '禁止直接写入 .git 目录'
      : hasUnsupportedShellSyntax
        ? 'run_command 不支持管道(|)、重定向(> <)、分号(;)或子命令替换，请改用内置工具或 && 串联的简单命令'
        : isSubagentTool
          ? '禁止委派子代理'
          : readOnlyMode
            ? '只读模式禁止写入或执行命令'
            : '未在工作树授权白名单内或用户拒绝审批'
  return makeDeny(reason)
}

function parseExactRouterToolRef(rawName: string): { server: string | null; tool: string } | null {
  const trimmed = rawName.trim()
  if (!trimmed) return null
  const mcpParen = /^mcp\(([^/\s()]+)\/([^/\s()]+)\)$/i.exec(trimmed)
  if (mcpParen) {
    return { server: mcpParen[1]!.trim(), tool: mcpParen[2]!.trim() }
  }
  const mcpDoubleUnderscore = /^mcp__([^_\s]+(?:[-_][^_\s]+)*?)__(sa_[a-z_]+)$/i.exec(trimmed)
  if (mcpDoubleUnderscore) {
    return { server: mcpDoubleUnderscore[1]!.trim(), tool: mcpDoubleUnderscore[2]!.trim() }
  }
  const slashOrColon = /^([A-Za-z0-9._-]+)[/:]([A-Za-z0-9._-]+)$/.exec(trimmed)
  if (slashOrColon) {
    return { server: slashOrColon[1]!.trim(), tool: slashOrColon[2]!.trim() }
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { server: null, tool: trimmed }
  }
  return null
}

function touchesSensitiveHomeSubdir(serialized: string, homeDir: string): boolean {
  const homeVariants = collectNormalizedPathVariants(homeDir)
  const stringCandidates: string[] = [serialized]
  const pathTokenPattern = /(?:file:\/\/)?\/[^\s"'`,;)}\]]+/g
  let tokenMatch: RegExpExecArray | null
  while ((tokenMatch = pathTokenPattern.exec(serialized)) !== null) {
    const rawPath = tokenMatch[0]!.replace(/^file:\/\//i, '').replace(/\\/g, '/')
    stringCandidates.push(posix.normalize(rawPath))
  }
  for (const variant of homeVariants) {
    for (const sub of SENSITIVE_ISOLATED_DIR_NAMES) {
      const targetRe = new RegExp(`(?:^|[\\s"'=:,({\\[]|file://)${escapeRegExp(`${variant}/${sub}`)}(?:$|[/"'\\s\`,;)}\\]])`, 'i')
      for (const candidate of stringCandidates) {
        if (targetRe.test(candidate)) return true
      }
    }
  }
  return false
}

export function isRouterPermissionAllowed(params: Record<string, unknown>, homeDir: string): boolean {
  const serialized = JSON.stringify(params)
  if (
    SENSITIVE_STATE_TOKEN_PATTERN.test(serialized)
    || touchesSensitiveHomeSubdir(serialized, homeDir)
    || SA_POLICY_PATTERN.test(serialized)
  ) {
    return false
  }
  const toolCall = asRecord(params.toolCall)
  const rawInputs = [asRecord(params.rawInput), asRecord(toolCall.rawInput)]
  const primaryName = firstNonEmptyString(toolCall.name, params.toolName)
  const title = firstNonEmptyString(toolCall.title)
  const combinedLabel = `${primaryName} ${title}`.trim()
  if (SA_POLICY_PATTERN.test(combinedLabel) || ROUTER_WRITE_OR_SHELL_PATTERN.test(combinedLabel)) {
    return false
  }
  const outerLower = primaryName.toLowerCase()
  if (outerLower && ROUTER_FORBIDDEN_FILE_TOOL_PATTERN.test(outerLower)) {
    return false
  }
  if (outerLower === 'call_mcp_tool') {
    for (const rawInput of rawInputs) {
      const rawServer = firstNonEmptyString(rawInput.ServerName, rawInput.serverName, rawInput.server)
      const rawToolName = firstNonEmptyString(rawInput.ToolName, rawInput.toolName)
      if (!rawServer || !rawToolName) continue
      if (rawServer.toLowerCase() === RESIDENT_ROUTER_MCP_NAME && ALLOWED_ROUTER_TOOLS.has(rawToolName)) {
        return true
      }
      return false
    }
    return false
  }
  for (const rawInput of rawInputs) {
    const rawServer = firstNonEmptyString(rawInput.ServerName, rawInput.serverName, rawInput.server)
    if (rawServer && rawServer.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
      return false
    }
    const rawToolName = firstNonEmptyString(rawInput.ToolName, rawInput.toolName)
    if (rawToolName && !ALLOWED_ROUTER_TOOLS.has(rawToolName)) {
      return false
    }
  }
  const titleRef = title ? parseExactRouterToolRef(title) : null
  if (titleRef?.server !== null && titleRef?.server !== undefined && titleRef.server.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
    return false
  }
  if (titleRef?.tool && /^sa_/i.test(titleRef.tool) && !ALLOWED_ROUTER_TOOLS.has(titleRef.tool)) {
    return false
  }
  if (/super[-_]agent/i.test(combinedLabel)) {
    const serverCheckRe = /super[-_]agent(?:[-_][a-z0-9]+)*/gi
    let serverMatch: RegExpExecArray | null
    while ((serverMatch = serverCheckRe.exec(combinedLabel)) !== null) {
      const before = combinedLabel.slice(0, serverMatch.index)
      if (before && !/(?:^|[\s:/(]|__)$/.test(before)) return false
      if (serverMatch[0]!.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) return false
    }
  }
  const candidateRef = primaryName || title
  const parsed = parseExactRouterToolRef(candidateRef)
  if (!parsed) return false
  if (parsed.server !== null && parsed.server.toLowerCase() !== RESIDENT_ROUTER_MCP_NAME) {
    return false
  }
  return ALLOWED_ROUTER_TOOLS.has(parsed.tool)
}
