import { realpathSync } from 'node:fs'
import { join, posix, resolve as resolvePath, sep } from 'node:path'
import { isNoWorkspace, type AccessMode, type GitDeliveryMode } from './contracts.ts'
import type { SuperAgentPaths } from './paths.ts'
import {
  SENSITIVE_HARD_DENY_DIR_NAMES,
  SENSITIVE_ISOLATED_DIR_NAMES,
  SENSITIVE_READABLE_LOG_DIR_NAMES,
  SENSITIVE_STATE_FILE_NAMES,
  SENSITIVE_STATE_TOKEN_PATTERN,
  SENSITIVE_WRITE_PROTECTED_DIR_NAMES,
  assertSafePathInput,
  buildCodexSensitiveFilesystemMap,
  canonicalizePath,
  collectSensitiveHardDenyDirs,
  collectSensitiveIsolatedDirs,
  collectSensitiveStateFiles,
  collectSensitiveWriteProtectedDirs,
  expandHomeVars,
  expandPathVariants,
  extractPatchTargetPaths,
  isPathStrictlyInsideDir,
} from './path-isolation.ts'
import {
  isCodexWriteCommandAutoApproved,
  isScopedLocalWorktreeCommandAllowed,
} from './workspace-guard/worktree-commands.ts'
import {
  isScopedReadOnlyWorkspaceCommandAllowed,
} from './workspace-guard/readonly-commands.ts'
import {
  asRecord,
  detectUnsupportedShellSyntax,
  extractMergedToolInput,
  firstNonEmptyString,
  hasRecursiveRmCommand,
  isExactWorkerCallbackTool,
  isInsideDotGitDir,
  normalizeForPlatformPathCompare,
  parseExactRouterToolRef,
  resolveRealPathWithAncestors,
} from './workspace-guard/shell-helpers.ts'

export {
  SENSITIVE_HARD_DENY_DIR_NAMES,
  SENSITIVE_ISOLATED_DIR_NAMES,
  SENSITIVE_READABLE_LOG_DIR_NAMES,
  SENSITIVE_STATE_FILE_NAMES,
  SENSITIVE_STATE_TOKEN_PATTERN,
  SENSITIVE_WRITE_PROTECTED_DIR_NAMES,
  assertSafePathInput,
  buildCodexSensitiveFilesystemMap,
  canonicalizePath,
  collectSensitiveHardDenyDirs,
  collectSensitiveIsolatedDirs,
  collectSensitiveStateFiles,
  collectSensitiveWriteProtectedDirs,
  expandPathVariants,
  isPathStrictlyInsideDir,
  isCodexWriteCommandAutoApproved,
  isScopedLocalWorktreeCommandAllowed,
  isScopedReadOnlyWorkspaceCommandAllowed,
}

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

const ROUTER_FORBIDDEN_FILE_TOOL_PATTERN = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|grep_search|find_by_name|read|grep|glob|ls|fetch)$/i
const ROUTER_WRITE_OR_SHELL_PATTERN = /(?:write_file|edit_file|write_to_file|replace_file_content|create_file|delete_file|move_file|run_command|apply_patch|\bbash\b|\bshell\b|\bexec_command\b|terminal)/i
const SA_POLICY_PATTERN = /(?:^|[^a-z0-9])sa_policy(?:$|[^a-z0-9])/i

const NON_EXEC_WRITE_TOOL_PATTERN = /(?:^|[^a-z0-9_])(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file)(?:[^a-z0-9_]|$)/i
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch'])
const WRITE_OR_EXEC_PATTERN = /(write|edit|delete|remove|create|patch|apply|exec|shell|bash|command|terminal|run_|mkdir|touch|chmod|chown|mv|rm)/i
const WORKER_TOOL_PATTERN = /(super-agent-worker|sa_worker_progress|sa_worker_attention|sa_worker_report|sa_worker_handback)/i
const SUBAGENT_DELEGATION_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm)(?:[^a-z0-9_]|$)/i
const ALLOWED_WORKER_SUBAGENT_TOOL_PATTERN = /(?:^|[^a-z0-9_])(invoke_subagent|define_subagent|manage_subagents)(?:[^a-z0-9_]|$)/i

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)]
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
const APPROVAL_QUOTE_FRAME_RE = /^["'“”‘’「」『』《》`]|["'“”‘’「」『』《》`]$/
const EXPLICIT_ALLOW_OPTION_RE = /^(?:allow|approve|yes|ok|okay|confirm|accept|permit)(?:$|[\s_:-](?:once|always|this|all|it|execution)$)|^(?:(?:允许|批准|同意|确认|放行|通过|准许)(?:执行|操作|运行|放行|通过|一次|本次)?|仅本次(?:允许|批准|同意|放行)|始终(?:允许|批准|同意|放行)|本次(?:允许|批准|同意|放行)|继续执行|可以执行)$/i

export function classifyApprovalOptionIntent(raw: unknown): ApprovalOptionIntent {
  if (typeof raw !== 'string') return 'unknown'
  const trimmed = raw.trim()
  if (!trimmed || /[?？]/.test(trimmed) || APPROVAL_QUOTE_FRAME_RE.test(trimmed)) return 'unknown'
  const normalized = trimmed.replace(/[。！!，,、；;]+$/g, '').trim()
  if (!normalized) return 'unknown'
  if (STRUCTURED_ALLOW_OPTION_RE.test(normalized)) return 'allow'
  if (STRUCTURED_DENY_OPTION_RE.test(normalized)) return 'deny'
  if (EN_DENY_OPTION_RE.test(normalized) || ZH_DENY_OPTION_RE.test(normalized)) return 'deny'
  if (EXPLICIT_ALLOW_OPTION_RE.test(normalized)) return 'allow'
  return 'unknown'
}

export const APPROVAL_CLASSIFIER_INLINE_JS = [
  'function classifyApprovalOption(optText) {',
  '  const trimmed = String(optText || "").trim();',
  `  if (!trimmed || /[?？]/.test(trimmed) || ${APPROVAL_QUOTE_FRAME_RE.toString()}.test(trimmed)) return "unknown";`,
  '  const normalized = trimmed.replace(/[。！!，,、；;]+$/g, "").trim();',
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
  for (const rawPatch of [mergedInput.patch, mergedInput.input, toolCall.patch, toolCall.input, params.patch, params.input]) {
    if (typeof rawPatch === 'string' && /\*\*\*\s+(?:Add|Update|Delete)\s+File:/.test(rawPatch)) {
      for (const target of extractPatchTargetPaths(rawPatch)) {
        out.add(target)
      }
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
  return expandHomeVars(raw, homeDir, null, effectiveHome)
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
