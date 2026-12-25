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

export const SENSITIVE_STATE_TOKEN_PATTERN = /(?:^|[\\/\s"'])(?:auth\.token|admin\.token|state\.sqlite(?:-wal|-shm)?|direct-turns|worker-tokens|worker-claims|daemon\.json|agy-app-endpoint\.json|auto-route-policy\.json|worker-sessions\.json|cli-sessions\.json|(?:antigravity-cli|antigravity|super-agent|\.gemini|\.codex)[\\/]settings\.json)(?:$|[\\/\s"'])/i

const ROUTER_FORBIDDEN_FILE_TOOL_PATTERN = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|grep_search|find_by_name|read|grep|glob|ls|fetch)$/i
const ROUTER_WRITE_OR_SHELL_PATTERN = /(?:write_file|edit_file|write_to_file|replace_file_content|create_file|delete_file|move_file|run_command|apply_patch|\bbash\b|\bshell\b|\bexec_command\b|terminal)/i
const SA_POLICY_PATTERN = /(?:^|[^a-z0-9])sa_policy(?:$|[^a-z0-9])/i

const NON_EXEC_WRITE_TOOL_PATTERN = /(?:^|[^a-z0-9_])(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file)(?:[^a-z0-9_]|$)/i
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch'])
const WRITE_OR_EXEC_PATTERN = /(write|edit|delete|remove|create|patch|apply|exec|shell|bash|command|terminal|run_|mkdir|touch|chmod|chown|mv|rm)/i
const WORKER_TOOL_PATTERN = /(super-agent-worker|sa_worker_progress|sa_worker_attention|sa_worker_report|sa_worker_handback)/i
const WORKER_CALLBACK_TOOL_NAMES = new Set(['sa_worker_report', 'sa_worker_progress', 'sa_worker_attention', 'sa_worker_handback'])
const FORBIDDEN_NPM_RUN_SCRIPTS = new Set(['publish', 'login', 'adduser', 'token', 'config'])
const ALLOWED_NPX_LOCAL_TOOLS = new Set(['tsc', 'tsx', 'vitest', 'jest', 'eslint', 'prettier', 'biome'])
const ALLOWED_NODE_LOADERS = new Set(['tsx', 'ts-node/esm'])
const ALLOWED_TSC_BOOL_FLAGS = new Set([
  '--noEmit', '--pretty', '--skipLibCheck', '--strict', '--declaration', '--sourceMap', '--build', '--listFiles', '--diagnostics', '--extendedDiagnostics',
])
const SUBAGENT_DELEGATION_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm)(?:[^a-z0-9_]|$)/i
const ALLOWED_WORKER_SUBAGENT_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents)(?:[^a-z0-9_]|$)/i
const READ_ONLY_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files', 'describe'])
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

export type ApprovalOptionIntent = 'allow' | 'deny' | 'unknown'

const STRUCTURED_ALLOW_OPTION_RE = /^(?:allow_once|allow_always|approve_once|approve_always)$/i
const STRUCTURED_DENY_OPTION_RE = /^(?:reject_once|reject_always|deny_once|deny_always)$/i
const EN_DENY_OPTION_RE = /^(?:reject|deny|cancel|abort|no|nope|refuse|disallow|disapprove|forbid|block|decline)(?:$|[\s_:-])|\b(?:do\s+not|don't|not)\s+(?:allow|approve|permit|accept|confirm|proceed)\b|reject_(?:once|always)|deny_(?:once|always)/i
const ZH_DENY_OPTION_RE = /(?:拒绝|否决|取消|驳回|打回|禁止|不予|不批准|不允许|不同意|不通过|不接受|不确认|不可|不要|不行|不放行|不执行|不得|暂不)|^否$/
const EXPLICIT_ALLOW_OPTION_RE = /^(?:allow|approve|yes|ok|okay|confirm|accept|permit)(?:$|[\s_:-](?:once|always|this|all|it)$)|^(?:允许|批准|同意|确认|放行|通过|准许|同意执行|允许一次|仅本次允许|始终允许|本次允许|允许本次)$/i

export function classifyApprovalOptionIntent(raw: unknown): ApprovalOptionIntent {
  if (typeof raw !== 'string') return 'unknown'
  const normalized = raw.trim().replace(/[。！!？?，,、；;]+$/g, '').trim()
  if (!normalized) return 'unknown'
  if (STRUCTURED_ALLOW_OPTION_RE.test(normalized)) return 'allow'
  if (STRUCTURED_DENY_OPTION_RE.test(normalized)) return 'deny'
  if (EN_DENY_OPTION_RE.test(normalized) || ZH_DENY_OPTION_RE.test(normalized)) return 'deny'
  if (EXPLICIT_ALLOW_OPTION_RE.test(normalized)) return 'allow'
  return 'unknown'
}

export const APPROVAL_CLASSIFIER_INLINE_JS = [
  'function classifyApprovalOption(optText) {',
  '  const normalized = String(optText || "").trim().replace(/[。！!？?，,、；;]+$/g, "").trim();',
  '  if (!normalized) return "unknown";',
  `  if (${STRUCTURED_ALLOW_OPTION_RE.toString()}.test(normalized)) return "allow";`,
  `  if (${STRUCTURED_DENY_OPTION_RE.toString()}.test(normalized)) return "deny";`,
  `  if (${EN_DENY_OPTION_RE.toString()}.test(normalized) || ${ZH_DENY_OPTION_RE.toString()}.test(normalized)) return "deny";`,
  `  if (${EXPLICIT_ALLOW_OPTION_RE.toString()}.test(normalized)) return "allow";`,
  '  return "unknown";',
  '}',
].join('\n')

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

function stripHarmlessStderrRedirect(commandLine: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!
    if (quote === "'") {
      out += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      out += ch
      if (ch === '\\' && i + 1 < commandLine.length) {
        out += commandLine[++i]!
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      continue
    }
    if (
      commandLine.slice(i, i + 4) === '2>&1'
      && (i === 0 || /\s/.test(commandLine[i - 1]!))
      && (i + 4 === commandLine.length || /[\s&]/.test(commandLine[i + 4]!))
    ) {
      i += 3
      continue
    }
    out += ch
  }
  return out
}

function detectUnsupportedShellSyntax(commandLine: string): string | null {
  const normalized = stripHarmlessStderrRedirect(commandLine)
  let quote: "'" | '"' | null = null
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!
    if (ch === '\r' || ch === '\n' || ch === '\0') {
      return 'run_command 不支持管道(|)、重定向(> <)、分号(;)、换行或子命令替换，请改用内置工具或 && 串联的简单命令'
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < normalized.length) {
        i += 1
        continue
      }
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '`' || (ch === '$' && normalized[i + 1] === '(')) {
        return 'run_command 双引号内不支持未转义的反引号或命令替换 $()，字面搜索请改用单引号'
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '|' || ch === ';' || ch === '<' || ch === '>' || ch === '`' || (ch === '$' && normalized[i + 1] === '(')) {
      return 'run_command 不支持管道(|)、重定向(> <)、分号(;)或子命令替换，请改用内置工具或 && 串联的简单命令'
    }
    if (ch === '&') {
      if (normalized[i + 1] === '&') {
        i += 1
        continue
      }
      return 'run_command 不支持管道(|)、重定向(> <)、分号(;)或子命令替换，请改用内置工具或 && 串联的简单命令'
    }
  }
  if (quote) {
    return 'run_command 包含未闭合的引号'
  }
  return null
}

function splitAndTokens(commandLine: string): string[][] | null {
  const normalized = stripHarmlessStderrRedirect(commandLine)
  if (detectUnsupportedShellSyntax(normalized) !== null) return null
  const segments: string[][] = []
  let current: string[] = []
  let token = ''
  let inToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < normalized.length) {
        token += normalized[++i]!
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
      if (normalized[i + 1] !== '&') return null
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
    if (ch === '$' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null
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

function isSafeGitRevRange(rawRev: string): boolean {
  if (!rawRev || rawRev.startsWith('-') || rawRev.startsWith('/')) return false
  if (!rawRev.includes('..')) return isSafeGitRev(rawRev)
  const sepToken = rawRev.includes('...') ? '...' : '..'
  const parts = rawRev.split(sepToken)
  if (parts.length !== 2) return false
  return isSafeGitRev(parts[0]!) && isSafeGitRev(parts[1]!)
}

function stripSafeGitLeadingC(
  args: readonly string[],
  workspaceDir: string,
): { readonly args: readonly string[]; readonly effectiveWs: string } | null {
  let idx = 0
  let effectiveWs = workspaceDir
  while (idx < args.length && args[idx] === '-C') {
    const dirArg = args[idx + 1] ?? ''
    if (!dirArg || isDotGitRelativePath(dirArg, effectiveWs) || !isTokenSafeInsideWorkspace(dirArg, effectiveWs)) {
      return null
    }
    effectiveWs = resolveRealPathWithAncestors(dirArg, effectiveWs)
    idx += 2
  }
  return { args: args.slice(idx), effectiveWs }
}

function isAllowedNodeLoaderSpec(loader: string, workspaceDir: string): boolean {
  if (!loader || loader.includes('\0')) return false
  if (ALLOWED_NODE_LOADERS.has(loader)) return true
  return /\.(?:js|mjs|cjs|ts|mts)$/i.test(loader)
    && !/[*?[{]/.test(loader)
    && !isDotGitRelativePath(loader, workspaceDir)
    && isRelativeSafeWorkspacePath(loader, workspaceDir)
}

function isSafePytestArgs(args: readonly string[], workspaceDir: string): boolean {
  let sawDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!sawDoubleDash && arg === '--') {
      sawDoubleDash = true
      continue
    }
    if (!sawDoubleDash && arg.startsWith('-')) {
      if (
        /^-[vqx]+$/.test(arg)
        || arg === '-s'
        || arg === '--no-header'
        || arg === '--color=no'
        || /^--tb=(?:auto|long|short|line|native|no)$/.test(arg)
        || /^--maxfail=[1-9]\d*$/.test(arg)
      ) {
        continue
      }
      if (arg === '-k' || arg === '-m') {
        const next = args[i + 1] ?? ''
        if (!next || next.includes('\0')) return false
        i += 1
        continue
      }
      return false
    }
    if (/[*?[{]/.test(arg) || isDotGitRelativePath(arg, workspaceDir) || !isTokenSafeInsideWorkspace(arg, workspaceDir)) {
      return false
    }
  }
  return true
}

function isSafeGoPackageArg(rawArg: string, workspaceDir: string): boolean {
  if (rawArg === './...' || rawArg === '.') return true
  const base = rawArg.endsWith('/...') ? rawArg.slice(0, -4) : rawArg
  if (!base || base.includes('..') || /[*?[{]/.test(base)) return false
  return !isDotGitRelativePath(base, workspaceDir) && isRelativeSafeWorkspacePath(base, workspaceDir)
}

function isRecursiveRmSegment(tokens: readonly string[]): boolean {
  if (tokens[0] !== 'rm') return false
  for (const arg of tokens.slice(1)) {
    if (arg === '--') break
    if (arg === '--recursive') return true
    if (/^-[A-Za-z]*[rR][A-Za-z]*$/.test(arg)) return true
  }
  return false
}

function hasRecursiveRmCommand(commandLine: string): boolean {
  const segments = splitAndTokens(commandLine.trim())
  if (segments) {
    return segments.some(isRecursiveRmSegment)
  }
  return /(?:^|&&|\s)rm\s+(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(?:\s|$)/.test(commandLine)
}

function isExactWorkerCallbackTool(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): boolean {
  const toolKind = firstNonEmptyString(toolCall.kind).toLowerCase()
  const primaryName = firstNonEmptyString(toolCall.name, params.toolName)
  if (/(exec|shell|bash|command|terminal)/i.test(`${toolKind} ${primaryName}`)) {
    return false
  }
  const mergedInput = extractMergedToolInput(params, toolCall)
  if (
    typeof mergedInput.CommandLine === 'string'
    || typeof mergedInput.command === 'string'
    || typeof mergedInput.cmd === 'string'
  ) {
    return false
  }
  if (primaryName.toLowerCase() === 'call_mcp_tool') {
    const server = firstNonEmptyString(mergedInput.ServerName, mergedInput.serverName, mergedInput.server).toLowerCase()
    const tool = firstNonEmptyString(mergedInput.ToolName, mergedInput.toolName)
    return server === 'super-agent-worker' && WORKER_CALLBACK_TOOL_NAMES.has(tool)
  }
  const ref = parseExactRouterToolRef(primaryName || firstNonEmptyString(toolCall.title))
  if (!ref) return false
  if (ref.server !== null && ref.server.toLowerCase() !== 'super-agent-worker') return false
  return WORKER_CALLBACK_TOOL_NAMES.has(ref.tool)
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

const FORBIDDEN_SCRIPT_FLAGS = new Set([
  '--require', '-r', '--import', '--loader', '--experimental-loader',
  '--eval', '-e', '--print', '-p', '--test-reporter', '--inspect', '--inspect-brk', '--env-file',
])

function isSafeLocalScriptArg(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('\0') || /[*?[{]/.test(rawArg) || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.startsWith('/')) {
    return false
  }
  const flagKey = rawArg.includes('=') ? rawArg.slice(0, rawArg.indexOf('=')) : rawArg
  if (FORBIDDEN_SCRIPT_FLAGS.has(flagKey)) return false
  if (/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=[A-Za-z0-9._,:-]+)?$/.test(rawArg) || /^-[A-Za-z0-9]+$/.test(rawArg)) {
    return true
  }
  return !isDotGitRelativePath(rawArg, workspaceDir) && isRelativeSafeWorkspacePath(rawArg, workspaceDir)
}

function isAllowedGitSegment(rawArgs: readonly string[], workspaceDir: string, accessMode: AccessMode = 'write'): boolean {
  const stripped = stripSafeGitLeadingC(rawArgs, workspaceDir)
  if (!stripped || stripped.args.length === 0) return false
  const effectiveWs = stripped.effectiveWs
  const sub = stripped.args[0] ?? ''
  const rest = stripped.args.slice(1)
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
      if (!isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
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
      if (!sawDoubleDash && !arg.includes(':') && (isSafeGitRevRange(arg) || (!arg.includes('/') && isSafeGitRev(arg)))) {
        if (!arg.includes('/') || arg.includes('..')) continue
      }
      if (!isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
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
    let sawDoubleDash = false
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '--oneline'
          || arg === '--stat'
          || arg === '--name-only'
          || arg === '--name-status'
          || arg === '--decorate'
          || arg === '--no-merges'
          || arg === '-p'
          || arg === '--patch'
          || arg === '--graph'
          || arg === '--abbrev-commit'
          || arg === '--reverse'
          || arg.startsWith('--format=')
          || arg.startsWith('--pretty=')
          || arg.startsWith('--grep=')
          || arg.startsWith('--since=')
          || arg.startsWith('--until=')
          || /^-[1-9]\d*$/.test(arg)
        ) {
          continue
        }
        if (arg.startsWith('--max-count=')) {
          if (!/^[1-9]\d*$/.test(arg.slice('--max-count='.length))) return false
          continue
        }
        if (arg === '-n') {
          const next = rest[i + 1] ?? ''
          if (!/^[1-9]\d*$/.test(next)) return false
          i++
          continue
        }
        if (arg === '-S') {
          const next = rest[i + 1] ?? ''
          if (!next || next.includes('\0')) return false
          i++
          continue
        }
        return false
      }
      if (!sawDoubleDash && (arg.includes('..') ? isSafeGitRevRange(arg) : (!arg.includes('/') && !existsSync(resolvePath(effectiveWs, arg)) && isSafeGitRev(arg)))) {
        continue
      }
      if (!isSafeReadOnlyPathArg(arg, effectiveWs)) return false
    }
    return true
  }
  if (sub === 'show') {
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
          || arg === '--no-patch'
          || arg === '--quiet'
          || arg === '--oneline'
          || arg === '-p'
          || arg === '--patch'
          || arg === '-s'
          || /^-U\d+$/.test(arg)
          || /^--unified=\d+$/.test(arg)
          || arg.startsWith('--format=')
          || arg.startsWith('--pretty=')
        ) {
          continue
        }
        return false
      }
      if (sawDoubleDash) {
        if (!isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
        continue
      }
      const colonIdx = arg.indexOf(':')
      if (colonIdx >= 0) {
        const revPart = arg.slice(0, colonIdx)
        const pathPart = arg.slice(colonIdx + 1)
        if (!isSafeGitRev(revPart) || !isRelativeSafeWorkspacePath(pathPart, effectiveWs)) return false
      } else if (!isSafeGitRev(arg)) {
        return false
      }
    }
    return true
  }
  if (sub === 'ls-files') {
    let sawDoubleDash = false
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (
          arg === '-c' || arg === '--cached'
          || arg === '-o' || arg === '--others'
          || arg === '-m' || arg === '--modified'
          || arg === '-d' || arg === '--deleted'
          || arg === '-i' || arg === '--ignored'
          || arg === '--exclude-standard'
          || arg === '-z'
          || arg === '--full-name'
        ) {
          continue
        }
        return false
      }
      if (!isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
    }
    return true
  }
  if (sub === 'describe') {
    for (const arg of rest) {
      if (arg.startsWith('-')) {
        if (
          arg === '--tags' || arg === '--always' || arg === '--abbrev=0'
          || /^--abbrev=\d+$/.test(arg) || arg === '--long' || arg === '--all'
          || arg === '--dirty' || arg === '--exact-match'
        ) {
          continue
        }
        return false
      }
      if (!isSafeGitRev(arg)) return false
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
  if (accessMode !== 'write') return false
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
      if (isDotGitRelativePath(arg, effectiveWs) || !isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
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
  if (sub === 'restore') {
    let sawDoubleDash = false
    let pathCount = 0
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (arg === '--staged' || arg === '-S' || arg === '--worktree' || arg === '-W') continue
        return false
      }
      if (isDotGitRelativePath(arg, effectiveWs) || !isRelativeSafeWorkspacePath(arg, effectiveWs)) return false
      pathCount += 1
    }
    return pathCount >= 1
  }
  if (sub === 'checkout') {
    if (rest[0] === '--' && rest.length >= 2) {
      return rest.slice(1).every(arg => !isDotGitRelativePath(arg, effectiveWs) && isRelativeSafeWorkspacePath(arg, effectiveWs))
    }
    if ((rest[0] === '-b' || rest[0] === '-B') && rest.length === 2) {
      const branch = rest[1] ?? ''
      return /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.startsWith('-') && !branch.includes('..') && !branch.endsWith('.lock') && branch !== '.git'
    }
    return false
  }
  if (sub === 'switch') {
    if (rest.length === 1) {
      const branch = rest[0]!
      return !branch.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.includes('..') && !branch.endsWith('.lock')
    }
    if (rest.length === 2 && (rest[0] === '-c' || rest[0] === '-C')) {
      const branch = rest[1]!
      return !branch.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.includes('..') && !branch.endsWith('.lock')
    }
    return false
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
  if (cmd === 'which') {
    return rest.length >= 1 && rest.every(arg => /^[A-Za-z0-9._-]+$/.test(arg))
  }
  if (cmd === 'stat' || cmd === 'realpath' || cmd === 'readlink' || cmd === 'basename' || cmd === 'dirname') {
    let sawDoubleDash = false
    let valueCount = 0
    for (const arg of rest) {
      if (!sawDoubleDash && arg === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && arg.startsWith('-')) {
        if (cmd === 'readlink' && (arg === '-f' || arg === '-n')) continue
        if (cmd === 'stat' && (arg === '-f' || arg === '-L' || arg === '-x')) continue
        if (cmd === 'realpath' && (arg === '-m' || arg === '-e')) continue
        return false
      }
      if (cmd === 'basename' || cmd === 'dirname') {
        if (arg.includes('\0') || arg.includes('..') || /[;&|`$()]/.test(arg)) return false
      } else if (!isSafeReadOnlyPathArg(arg, workspaceDir)) {
        return false
      }
      valueCount += 1
    }
    return valueCount >= 1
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
  if (cmd === 'sed') {
    if (rest.length < 3 || rest[0] !== '-n') return false
    const script = rest[1]!
    if (!/^\d+(?:,(?:\d+|\$))?p$/.test(script)) return false
    return rest.slice(2).every(arg => isSafeReadOnlyPathArg(arg, workspaceDir))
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
        if (/^-[inIrHnEFPvcoqlwUS]+$/.test(arg) || ALLOWED_SEARCH_LONG_FLAGS.has(arg) || arg === '--smart-case') {
          continue
        }
        return false
      }
      positionals.push(arg)
    }
    const pathArgs = hasExplicitPattern || (cmd === 'rg' && hasFilesFlag) ? positionals : positionals.slice(1)
    if (!hasExplicitPattern && !(cmd === 'rg' && hasFilesFlag) && positionals.length < 1) return false
    if (cmd === 'grep' && pathArgs.length < 1) return false
    return pathArgs.every(p => isSafeReadOnlyPathArg(p, workspaceDir))
  }
  if (cmd === 'git') {
    const stripped = stripSafeGitLeadingC(rest, workspaceDir)
    if (!stripped || stripped.args.length === 0) return false
    const sub = stripped.args[0] ?? ''
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
    return isAllowedGitSegment(stripped.args, stripped.effectiveWs, 'live_read')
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
  if ((accessMode !== 'write' && accessMode !== 'exclusive_exec') || !workspaceDir || isNoWorkspace(workspaceDir)) return false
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
    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
      if (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version' || rest[0] === 'test')) continue
      if (rest.length >= 2 && rest[0] === 'test' && rest[1] === '--') {
        if (!rest.slice(2).every(a => isSafeLocalScriptArg(a, workspaceDir))) return false
        continue
      }
      if (rest.length >= 2 && rest[0] === 'run') {
        const scriptName = rest[1]!
        if (!/^[A-Za-z0-9:._-]+$/.test(scriptName) || FORBIDDEN_NPM_RUN_SCRIPTS.has(scriptName.toLowerCase())) {
          return false
        }
        if (rest.length === 2) continue
        if (rest[2] !== '--') return false
        if (!rest.slice(3).every(a => isSafeLocalScriptArg(a, workspaceDir))) return false
        continue
      }
      return false
    }
    if (cmd === 'node') {
      let idx = 0
      let inputTypeModule = false
      while (idx < rest.length) {
        const flag = rest[idx]!
        if (
          flag === '--no-warnings'
          || flag === '--enable-source-maps'
          || flag === '--experimental-strip-types'
          || flag === '--experimental-transform-types'
          || /^--test-reporter=(?:spec|tap|dot|junit|lcov)$/.test(flag)
          || /^--test-timeout=\d+$/.test(flag)
        ) {
          idx += 1
          continue
        }
        if (flag === '--input-type=module') {
          inputTypeModule = true
          idx += 1
          continue
        }
        if (flag === '--input-type' && rest[idx + 1] === 'module') {
          inputTypeModule = true
          idx += 2
          continue
        }
        if (flag.startsWith('--conditions=')) {
          if (!/^[A-Za-z0-9._-]+$/.test(flag.slice('--conditions='.length))) return false
          idx += 1
          continue
        }
        if (flag === '--import' || flag === '--loader') {
          const loader = rest[idx + 1] ?? ''
          if (!isAllowedNodeLoaderSpec(loader, workspaceDir)) return false
          idx += 2
          continue
        }
        if (flag.startsWith('--import=') || flag.startsWith('--loader=')) {
          const loader = flag.slice(flag.indexOf('=') + 1)
          if (!isAllowedNodeLoaderSpec(loader, workspaceDir)) return false
          idx += 1
          continue
        }
        break
      }
      const tail = rest.slice(idx)
      if (tail.length < 1) return false
      if (tail[0] === '--test') {
        for (let i = 1; i < tail.length; i++) {
          const arg = tail[i]!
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
            const pattern = tail[i + 1] ?? ''
            if (!isAllowedTestNamePattern(pattern)) return false
            i++
            continue
          }
          if (arg.startsWith('-')) return false
          if (!isAllowedNodeTestArg(arg, workspaceDir)) return false
        }
        continue
      }
      if (tail[0] === '-e' || tail[0] === '--eval') {
        const code = tail[1] ?? ''
        const dangerous = SENSITIVE_STATE_TOKEN_PATTERN.test(code)
          || /\b(?:child_process|spawn|exec|execFile|execSync|unlink|rmSync|rmdir|process|eval\s*\(|new\s+Function)\b/.test(code)
          || code.includes('..')
          || /\/etc\/|\/System\/|\.ssh\/|\.gemini\/|\.codex\//.test(code)
        if (tail.length === 2 && code.trim().length > 0 && !dangerous) {
          continue
        }
        return false
      }
      if (inputTypeModule && !tail[0]) return false
      const script = tail[0]!
      if (
        script.startsWith('-')
        || !/\.(?:js|mjs|cjs|ts|mts)$/i.test(script)
        || /[*?[{]/.test(script)
        || isDotGitRelativePath(script, workspaceDir)
        || !isRelativeSafeWorkspacePath(script, workspaceDir)
        || !tail.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (cmd === 'tsx') {
      const script = rest[0] ?? ''
      if (
        rest.length < 1
        || script.startsWith('-')
        || !/\.(?:ts|mts|js|mjs|cjs)$/i.test(script)
        || /[*?[{]/.test(script)
        || isDotGitRelativePath(script, workspaceDir)
        || !isRelativeSafeWorkspacePath(script, workspaceDir)
        || !rest.slice(1).every(a => isSafeLocalScriptArg(a, workspaceDir))
      ) {
        return false
      }
      continue
    }
    if (cmd === 'tsc') {
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!
        if (arg === '-w' || arg === '--watch') return false
        if (ALLOWED_TSC_BOOL_FLAGS.has(arg)) continue
        if (arg === '--incremental') {
          const next = rest[i + 1] ?? ''
          if (next === 'true' || next === 'false') {
            i += 1
            continue
          }
          return false
        }
        if (arg === '-p' || arg === '--project') {
          const proj = rest[i + 1] ?? ''
          if (isDotGitRelativePath(proj, workspaceDir) || !isTokenSafeInsideWorkspace(proj, workspaceDir)) return false
          i += 1
          continue
        }
        return false
      }
      continue
    }
    if (cmd === 'npx') {
      if (rest.length < 1) return false
      let toolIdx = 0
      while (toolIdx < rest.length && rest[toolIdx]!.startsWith('-')) {
        const flag = rest[toolIdx]!
        if (flag === '--no-install') {
          toolIdx += 1
          continue
        }
        return false
      }
      const toolName = rest[toolIdx] ?? ''
      if (!ALLOWED_NPX_LOCAL_TOOLS.has(toolName)) return false
      const toolArgs = rest.slice(toolIdx + 1)
      if (toolName === 'tsc' && toolArgs.some(a => a === '-w' || a === '--watch')) return false
      if (!toolArgs.every(a => {
        if (a === '--yes' || a === '-y') return false
        if (a.startsWith('-')) return /^--?[A-Za-z0-9][A-Za-z0-9_-]*(?:=[A-Za-z0-9._,:-]+)?$/.test(a)
        return !isDotGitRelativePath(a, workspaceDir) && isTokenSafeInsideWorkspace(a, workspaceDir)
      })) {
        return false
      }
      continue
    }
    if (cmd === 'python3') {
      if (rest.length >= 2 && rest[0] === '-m' && rest[1] === 'pytest') {
        if (!isSafePytestArgs(rest.slice(2), workspaceDir)) return false
        continue
      }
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
    if (accessMode === 'write' && cmd === 'mkdir') {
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
    if (accessMode === 'write' && cmd === 'chmod') {
      if (rest.length < 2) return false
      const mode = rest[0]!
      if (!new Set(['+x', 'u+x', 'a+x', '755', '0755']).has(mode)) return false
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
      }
      continue
    }
    if (accessMode === 'write' && cmd === 'rmdir') {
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
    if (accessMode === 'write' && cmd === 'mv') {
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
    if (accessMode === 'write' && cmd === 'touch') {
      let pathCount = 0
      for (const arg of rest) {
        if (arg.startsWith('-')) return false
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (accessMode === 'write' && cmd === 'cp') {
      const paths: string[] = []
      let sawDoubleDash = false
      for (const arg of rest) {
        if (!sawDoubleDash && arg === '--') {
          sawDoubleDash = true
          continue
        }
        if (!sawDoubleDash && arg.startsWith('-')) {
          if (/^-[Rrfp]+$/.test(arg)) continue
          return false
        }
        if (isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) return false
        paths.push(arg)
      }
      if (paths.length < 2) return false
      continue
    }
    if (cmd === 'pytest') {
      if (!isSafePytestArgs(rest, workspaceDir)) return false
      continue
    }
    if (cmd === 'go') {
      const sub = rest[0] ?? ''
      if (sub !== 'test' && sub !== 'vet' && sub !== 'build') return false
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!
        if (arg.startsWith('-')) {
          if (arg === '-v' || arg === '-race' || arg === '-short' || /^--?count=[1-9]\d*$/.test(arg)) continue
          if (arg === '-run' || arg === '-timeout') {
            const next = rest[i + 1] ?? ''
            if (!next || next.includes('\0')) return false
            i += 1
            continue
          }
          if (arg === '-o' && sub === 'build') {
            const outPath = rest[i + 1] ?? ''
            if (isDotGitRelativePath(outPath, workspaceDir) || !isRelativeSafeWorkspacePath(outPath, workspaceDir)) return false
            i += 1
            continue
          }
          return false
        }
        if (!isSafeGoPackageArg(arg, workspaceDir)) return false
      }
      continue
    }
    if (cmd === 'cargo') {
      const sub = rest[0] ?? ''
      if (sub !== 'test' && sub !== 'check' && sub !== 'build') return false
      let sawDoubleDash = false
      for (let i = 1; i < rest.length; i++) {
        const arg = rest[i]!
        if (!sawDoubleDash && arg === '--') {
          sawDoubleDash = true
          continue
        }
        if (sawDoubleDash) {
          if (!isAllowedTestNamePattern(arg)) return false
          continue
        }
        if (arg.startsWith('-')) {
          if (
            arg === '--workspace'
            || arg === '--all-targets'
            || arg === '--lib'
            || arg === '--bins'
            || arg === '--tests'
            || arg === '--release'
            || arg === '--offline'
            || arg === '--locked'
            || arg === '--quiet'
            || arg === '-q'
          ) {
            continue
          }
          if (arg === '-p' || arg === '--package' || arg === '--test') {
            const next = rest[i + 1] ?? ''
            if (!/^[A-Za-z0-9._-]+$/.test(next)) return false
            i += 1
            continue
          }
          return false
        }
        if (!isAllowedTestNamePattern(arg)) return false
      }
      continue
    }
    if (accessMode === 'write' && cmd === 'rm') {
      let sawDoubleDash = false
      let pathCount = 0
      for (const arg of rest) {
        if (!sawDoubleDash && arg === '--') {
          sawDoubleDash = true
          continue
        }
        if (!sawDoubleDash && arg.startsWith('-')) {
          if (arg === '-f') continue
          return false
        }
        if (/[*?[{]/.test(arg) || isDotGitRelativePath(arg, workspaceDir) || !isRelativeSafeWorkspacePath(arg, workspaceDir)) {
          return false
        }
        pathCount += 1
      }
      if (pathCount < 1) return false
      continue
    }
    if (cmd === 'git') {
      if (!isAllowedGitSegment(rest, workspaceDir, accessMode)) return false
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
  readonly sandboxedTurbo?: boolean
}): AgyPermissionVerdict {
  const { params, workspaceDir, accessMode, paths, effectiveHome } = input
  const toolCall = asRecord(params.toolCall)
  if (isExactWorkerCallbackTool(params, toolCall)) {
    return { decision: 'allow', reason: 'Worker 回调工具已放行' }
  }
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
  const unsupportedShellReason = isExecCommand && cmdLine ? detectUnsupportedShellSyntax(cmdLine) : null
  const hasUnsupportedShellSyntax = unsupportedShellReason !== null
  const isRecursiveRm = isExecCommand && Boolean(cmdLine) && hasRecursiveRmCommand(cmdLine)

  const safeLabel = (combinedLabel || kind || 'unknown').replace(/`/g, "'")
  const sanitizedCmd = cmdLine ? cmdLine.slice(0, 80).replace(/`/g, "'") : ''
  const shouldShowRawPath = Boolean(rawPath) && !combinedLabel.includes(rawPath)
  const shouldShowCmd = !rawPath && Boolean(cmdLine) && !combinedLabel.includes(cmdLine.slice(0, 48))
  const targetHint = shouldShowRawPath ? ` ${rawPath}` : (shouldShowCmd ? ` ${sanitizedCmd}` : '')
  const makeDeny = (reason: string): AgyPermissionVerdict => ({
    decision: 'deny',
    reason,
    denialSummary: `权限拒绝(${safeLabel}${targetHint}): ${reason}`,
  })

  if (!touchesSensitive && !touchesOutOfWorkspaceWrite && !isRecursiveRm && (!isSubagentTool || subagentAllowed)) {
    if (subagentAllowed) {
      return { decision: 'allow', reason: '已显式授权调用内部子代理工具' }
    }
    if (input.sandboxedTurbo === true) {
      if (touchesDotGitWrite) {
        return makeDeny('禁止直接修改 .git 目录内部文件')
      }
      if (
        isExecCommand
        && cmdLine
        && (input.gitDeliveryMode ?? 'local_only') === 'local_only'
        && /\bgit\s+push\b/i.test(cmdLine)
      ) {
        return makeDeny('local_only 模式禁止执行远端 git push')
      }
      if (!readOnlyMode) {
        return { decision: 'allow', reason: '内核 Seatbelt 沙箱保护下的 Turbo 自动放行' }
      }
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
          prompt: `AGY CLI 请求操作权限 (${safeLabel})${rawPath ? `: ${rawPath}` : ''}`,
          optionIds: options.map(o => o.optionId),
          denialSummary: `权限拒绝(${safeLabel}${targetHint}): ${fallbackReason}`,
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
      : isRecursiveRm
        ? '禁止递归删除（rm -r/-rf），请改用单文件删除或移入隔离目录'
        : hasUnsupportedShellSyntax
        ? unsupportedShellReason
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
    || /(?:^|[\\/\s"'])settings\.json(?:$|[\\/\s"'])/i.test(serialized)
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
