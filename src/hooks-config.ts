/** @author Pjh */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConsistencyBackup, inspectExistingSqliteStartupSha, type BackupConfigFileInput, type BackupMetadata } from './backup.ts'
import { NO_WORKSPACE_SCOPE, type PoolKey } from './contracts.ts'
import { resolvePaths, resolveRepoGitSha } from './paths.ts'
import { resolveRuntimeFeatureFlags } from './features.ts'

export type HookHostKind = 'agy' | 'codex'

export interface InstallHooksOptions {
  readonly homeDir?: string
  readonly agyHooksPath?: string
  readonly codexHooksPath?: string
  readonly nodeBin?: string
  readonly hookScriptPath?: string
  readonly gitSha?: string
  readonly uninstall?: boolean
  readonly dryRun?: boolean
  readonly codexSurfaceEnabled?: boolean
}

export interface InstallHooksResult {
  readonly dryRun: boolean
  readonly uninstall: boolean
  readonly agyHooksPath: string
  readonly codexHooksPath: string
  readonly agyUpdated: boolean
  readonly codexUpdated: boolean
  readonly agyHookGroupName: string
  readonly backup?: BackupMetadata | null
}

const AGY_HOOK_GROUP = 'super-agent-auto-route'
const AGY_WRITE_MATCHER =
  'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|delete_file|move_file|replace|run_command|schedule|read_file|view_file|view_file_outline|view_code_item|grep_search|find_by_name|list_dir'
const CODEX_WRITE_MATCHER =
  'Write|Edit|MultiEdit|ApplyPatch|apply_patch|NotebookEdit|Bash|exec_command|shell|shell_command|Read|Grep|Glob|LS|read_file|grep_search|find_by_name|list_dir'
const POST_SUBMIT_MATCHER = 'sa_submit|mcp__super-agent__sa_submit|mcp__super_agent__sa_submit|call_mcp_tool'

const DEFAULT_HOOK_SCRIPT_PATH = fileURLToPath(new URL('../bin/auto-route-hook.mjs', import.meta.url))

function defaultAgyHooksPath(): string {
  return join(homedir(), '.gemini', 'config', 'hooks.json')
}

function defaultCodexHooksPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  return join(codexHome, 'hooks.json')
}

function readJsonObjectOrEmpty(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Hooks 配置文件格式无效（必须为 JSON 对象）: ${filePath}`)
  }
  return parsed as Record<string, unknown>
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
}

function quoteCommandArg(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`
}

function buildHookCommand(
  nodeBin: string,
  hookScriptPath: string,
  host: HookHostKind,
  event: string,
  homeDir?: string,
): string {
  const base = `${quoteCommandArg(nodeBin)} ${quoteCommandArg(hookScriptPath)} --host ${host} --event ${event}`
  return homeDir ? `${base} --home ${quoteCommandArg(resolve(homeDir))}` : base
}

function isManagedCodexEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
  const hooks = (entry as Record<string, unknown>).hooks
  if (!Array.isArray(hooks)) return false
  return hooks.some(h => (
    typeof h === 'object'
    && h !== null
    && typeof (h as Record<string, unknown>).command === 'string'
    && ((h as Record<string, unknown>).command as string).includes('auto-route-hook.mjs')
  ))
}

export function installHostHooks(options: InstallHooksOptions = {}): InstallHooksResult {
  const customAgy = Boolean(options.agyHooksPath?.trim())
  const customCodex = Boolean(options.codexHooksPath?.trim())
  const explicitHome = options.homeDir?.trim()
  const agyHooksPath = resolve(options.agyHooksPath?.trim() || defaultAgyHooksPath())
  const codexHooksPath = resolve(options.codexHooksPath?.trim() || defaultCodexHooksPath())
  const nodeBin = options.nodeBin?.trim() || process.execPath
  const hookScriptPath = resolve(options.hookScriptPath?.trim() || DEFAULT_HOOK_SCRIPT_PATH)
  const uninstall = options.uninstall === true
  const dryRun = options.dryRun === true

  const agyRoot = { ...readJsonObjectOrEmpty(agyHooksPath) }
  let agyUpdated = false
  if (uninstall) {
    if (AGY_HOOK_GROUP in agyRoot) {
      delete agyRoot[AGY_HOOK_GROUP]
      agyUpdated = true
    }
  } else {
    agyRoot[AGY_HOOK_GROUP] = {
      SessionStart: [
        {
          type: 'command',
          command: buildHookCommand(nodeBin, hookScriptPath, 'agy', 'SessionStart', explicitHome),
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: buildHookCommand(nodeBin, hookScriptPath, 'agy', 'PreInvocation', explicitHome),
          timeout: 30,
        },
      ],
      PreToolUse: [
        {
          matcher: AGY_WRITE_MATCHER,
          hooks: [
            {
              type: 'command',
              command: buildHookCommand(nodeBin, hookScriptPath, 'agy', 'PreToolUse', explicitHome),
              timeout: 5,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: POST_SUBMIT_MATCHER,
          hooks: [
            {
              type: 'command',
              command: buildHookCommand(nodeBin, hookScriptPath, 'agy', 'PostToolUse', explicitHome),
              timeout: 5,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: buildHookCommand(nodeBin, hookScriptPath, 'agy', 'Stop', explicitHome),
          timeout: 5,
        },
      ],
    }
    agyUpdated = true
  }

  const codexRoot = { ...readJsonObjectOrEmpty(codexHooksPath) }
  const enableCodexHooks = uninstall || (options.codexSurfaceEnabled ?? resolveRuntimeFeatureFlags({ homeDir: explicitHome }).codexSurface)
  let codexUpdated = false
  if (enableCodexHooks) {
    const existingCodexHooks = (
      typeof codexRoot.hooks === 'object' && codexRoot.hooks !== null && !Array.isArray(codexRoot.hooks)
        ? { ...(codexRoot.hooks as Record<string, unknown>) }
        : {}
    )
    const codexEvents: Array<{ readonly event: string; readonly matcher?: string }> = [
      { event: 'SessionStart', matcher: 'startup|resume|clear|compact' },
      { event: 'UserPromptSubmit' },
      { event: 'PreToolUse', matcher: CODEX_WRITE_MATCHER },
      { event: 'PostToolUse', matcher: POST_SUBMIT_MATCHER },
      { event: 'Stop' },
    ]
    for (const spec of codexEvents) {
      const prev = Array.isArray(existingCodexHooks[spec.event]) ? existingCodexHooks[spec.event] as unknown[] : []
      const cleaned = prev.filter(item => !isManagedCodexEntry(item))
      if (uninstall) {
        if (cleaned.length > 0) existingCodexHooks[spec.event] = cleaned
        else delete existingCodexHooks[spec.event]
      } else {
        cleaned.push({
          ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}),
          hooks: [
            {
              type: 'command',
              command: buildHookCommand(nodeBin, hookScriptPath, 'codex', spec.event, explicitHome),
              timeout: spec.event === 'UserPromptSubmit' ? 30 : 5,
            },
          ],
        })
        existingCodexHooks[spec.event] = cleaned
      }
    }
    codexRoot.hooks = existingCodexHooks
    codexUpdated = true
  }

  let backup: BackupMetadata | null = null
  if (!dryRun) {
    const agyExists = existsSync(agyHooksPath)
    const codexExists = existsSync(codexHooksPath)
    let backupsDir: string
    let dbPath: string | undefined
    let policyPath: string | undefined
    if (explicitHome) {
      const paths = resolvePaths({ homeDir: explicitHome })
      backupsDir = paths.backupsDir
      dbPath = paths.dbPath
      policyPath = paths.autoRoutePolicyPath
    } else if (customAgy || customCodex) {
      backupsDir = join(dirname(customAgy ? agyHooksPath : codexHooksPath), '.super-agent-backups')
    } else {
      const paths = resolvePaths()
      backupsDir = paths.backupsDir
      dbPath = paths.dbPath
      policyPath = paths.autoRoutePolicyPath
    }
    const dbNonEmpty = dbPath ? inspectExistingSqliteStartupSha(dbPath).nonEmpty : false
    if (agyExists || codexExists || dbNonEmpty) {
      const configFiles: BackupConfigFileInput[] = []
      if (agyExists) configFiles.push({ name: 'agy-hooks.json', sourcePath: agyHooksPath })
      if (codexExists) configFiles.push({ name: 'codex-hooks.json', sourcePath: codexHooksPath })
      if (policyPath && existsSync(policyPath)) {
        configFiles.push({ name: 'auto-route-policy.json', sourcePath: policyPath })
      }
      backup = createConsistencyBackup({
        backupsDir,
        reason: uninstall ? 'uninstall-hooks' : 'install-hooks',
        gitSha: options.gitSha?.trim() || resolveRepoGitSha() || 'unknown',
        ...(dbNonEmpty && dbPath ? { dbPath } : {}),
        configFiles,
      })
    }
    if (agyUpdated) writeJsonAtomic(agyHooksPath, agyRoot)
    if (codexUpdated) writeJsonAtomic(codexHooksPath, codexRoot)
  }

  return {
    dryRun,
    uninstall,
    agyHooksPath,
    codexHooksPath,
    agyUpdated,
    codexUpdated,
    agyHookGroupName: AGY_HOOK_GROUP,
    backup,
  }
}

export function detectHookSurface(options: {
  readonly host: HookHostKind
  readonly input: Record<string, unknown>
  readonly env?: NodeJS.ProcessEnv
}): PoolKey {
  if (options.host === 'codex') return 'codex-cli'
  const env = options.env ?? process.env
  const transcriptPath = typeof options.input.transcriptPath === 'string'
    ? options.input.transcriptPath.replaceAll('\\', '/')
    : ''
  const artifactDir = typeof options.input.artifactDirectoryPath === 'string'
    ? options.input.artifactDirectoryPath.replaceAll('\\', '/')
    : ''
  const combinedPath = `${transcriptPath}\0${artifactDir}`
  if (combinedPath.includes('/antigravity-cli/') || combinedPath.includes('/antigravity-cli')) {
    return 'agy-cli'
  }
  if (combinedPath.includes('/antigravity/') || combinedPath.includes('/antigravity')) {
    return 'agy-app'
  }
  const appDataDir = typeof options.input.appDataDir === 'string' ? options.input.appDataDir.trim() : ''
  if (appDataDir === 'antigravity-cli') return 'agy-cli'
  if (appDataDir === 'antigravity') return 'agy-app'
  if (env.ANTIGRAVITY_LS_ADDRESS?.trim() && !env.TERM_PROGRAM?.trim()) {
    return 'agy-app'
  }
  return 'agy-cli'
}

export function extractHookWorkspace(options: {
  readonly host: HookHostKind
  readonly input: Record<string, unknown>
  readonly cwd?: string
}): string {
  const normalizeDir = (raw: string): string => {
    const abs = resolve(raw)
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  if (options.host === 'agy') {
    const rawPaths = options.input.workspacePaths
    if (Array.isArray(rawPaths)) {
      const valid = rawPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => p.trim())
      if (valid.length === 0) return NO_WORKSPACE_SCOPE
      return normalizeDir(valid[0]!)
    }
    return NO_WORKSPACE_SCOPE
  }
  const codexCwd = typeof options.input.cwd === 'string' && options.input.cwd.trim()
    ? options.input.cwd.trim()
    : (options.cwd?.trim() || process.cwd())
  return normalizeDir(codexCwd)
}

function canonicalizeForGuard(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  const abs = trimmed.startsWith('/') ? resolve(trimmed) : resolve(baseDir, trimmed)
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

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'move_file',
  'replace',
  'Write',
  'Edit',
  'MultiEdit',
  'ApplyPatch',
  'apply_patch',
  'NotebookEdit',
])

const SHELL_TOOLS = new Set(['run_command', 'Bash', 'exec_command', 'shell', 'shell_command'])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files', 'remote', 'describe', 'tag',
])

const SAFE_READ_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'which', 'command', 'echo', 'printf',
  'true', 'false', 'test', '[', 'stat', 'readlink', 'realpath', 'basename', 'dirname',
])

function extractWriteTargets(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName === 'ApplyPatch' || toolName === 'apply_patch') {
    const patchText = typeof args.patch === 'string'
      ? args.patch
      : (typeof args.input === 'string' ? args.input : '')
    const targets: string[] = []
    const regex = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$|^\*\*\*\s+Move\s+to:\s+(.+)$/gm
    let match: RegExpExecArray | null
    while ((match = regex.exec(patchText)) !== null) {
      const target = (match[1] ?? match[2] ?? '').trim()
      if (target) targets.push(target)
    }
    return targets
  }
  const paths: string[] = []
  for (const key of ['TargetFile', 'Path', 'file_path', 'path', 'notebook_path', 'destination', 'source']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      paths.push(val.trim())
    }
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const p = (item as Record<string, unknown>).file_path ?? (item as Record<string, unknown>).Path
        if (typeof p === 'string' && p.trim()) paths.push(p.trim())
      }
    }
  }
  return paths
}

function isSafeArtifactPath(canonicalTarget: string, sessionId: string, homeDir: string): boolean {
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/')) return false
  const allowedPrefixes = [
    canonicalizeForGuard(join(homeDir, '.gemini', 'antigravity', 'brain', sessionId), homeDir),
    canonicalizeForGuard(join(homeDir, '.gemini', 'antigravity-cli', 'brain', sessionId), homeDir),
  ]
  return allowedPrefixes.some(prefix => (
    canonicalTarget === prefix || canonicalTarget.startsWith(`${prefix}/`)
  ))
}

function isReadOnlyShellSegment(segment: string): boolean {
  const trimmed = segment.trim()
  if (!trimmed) return true
  if (/(^|[^0-9&])>>?/.test(trimmed)) {
    const withoutDevNull = trimmed.replace(/(?:\d*>>?\s*\/dev\/null|\d*>&\d+)/g, '')
    if (/(^|[^0-9&])>>?/.test(withoutDevNull)) return false
  }
  const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (tokens.length === 0) return true
  let idx = 0
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++
  const cmdRaw = tokens[idx]
  if (!cmdRaw) return true
  const cmd = basename(cmdRaw.replace(/^["']|["']$/g, ''))
  if (cmd === 'super-agent') return true
  if (cmd === 'git') {
    const sub = tokens[idx + 1]?.replace(/^["']|["']$/g, '') ?? ''
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
    if (sub === 'branch' && tokens.slice(idx + 2).some(t => /^-[dDmMcC]/.test(t))) return false
    return true
  }
  if (cmd === 'find') {
    return !tokens.slice(idx + 1).some(t => /^-?(?:delete|exec|execdir|ok|okdir|fprint)/.test(t))
  }
  if (cmd === 'sed') {
    return !tokens.slice(idx + 1).some(t => /^-[A-Za-z]*i/.test(t))
  }
  return SAFE_READ_COMMANDS.has(cmd)
}

export function isShellCommandReadOnly(commandLine: string): boolean {
  const trimmed = commandLine.trim()
  if (!trimmed) return true
  if (trimmed.includes('$(') || trimmed.includes('`') || trimmed.includes('\n')) return false
  const segments = trimmed.split(/(?:\s*&&\s*|\s*\|\|\s*|\s*;\s*|\s*\|\s*)/)
  return segments.every(seg => isReadOnlyShellSegment(seg))
}

export interface PreToolGuardResult {
  readonly allow: boolean
  readonly reason?: string
}

export function evaluatePreToolGuard(options: {
  readonly toolName: string
  readonly toolArgs: Record<string, unknown>
  readonly surface: PoolKey
  readonly sessionId: string
  readonly workspace: string
  readonly homeDir?: string
}): PreToolGuardResult {
  const { toolName, toolArgs, surface, sessionId, workspace } = options
  const home = options.homeDir ?? homedir()

  if (
    toolName.startsWith('sa_')
    || toolName.startsWith('mcp__super-agent__')
    || toolName.startsWith('mcp__super_agent__')
    || (toolName === 'call_mcp_tool' && toolArgs.ServerName === 'super-agent')
  ) {
    return { allow: true }
  }

  const blockReason = (detail: string) =>
    `${detail}当前自动路由（Auto-Route Gate）已启用，前台 ${surface} 主会话保持只读 Router 角色。请调用 sa_submit（surface="${surface}", clientSessionId="${sessionId}", workspace="${workspace}", tasks=[...]）派发给 Worker 执行；派单后默认异步立即返回（仅在用户明确要求同步等待时再调 sa_wait）。`

  if (FILE_WRITE_TOOLS.has(toolName)) {
    const targets = extractWriteTargets(toolName, toolArgs)
    if (targets.length === 0) {
      return { allow: false, reason: blockReason(`禁止主会话直接调用写工具 ${toolName}。`) }
    }
    const baseDir = workspace === NO_WORKSPACE_SCOPE ? home : workspace
    const allSafe = targets.every(t => isSafeArtifactPath(canonicalizeForGuard(t, baseDir), sessionId, home))
    if (allSafe) return { allow: true }
    return { allow: false, reason: blockReason(`禁止主会话直接修改文件（${targets[0]}）。`) }
  }

  if (SHELL_TOOLS.has(toolName)) {
    const cmdLine = String(
      toolArgs.CommandLine ?? toolArgs.command ?? toolArgs.cmd ?? '',
    ).trim()
    if (!cmdLine || isShellCommandReadOnly(cmdLine)) {
      return { allow: true }
    }
    return {
      allow: false,
      reason: blockReason(`禁止主会话直接执行变更型 Shell 命令（${cmdLine.slice(0, 80)}）。`),
    }
  }

  return { allow: true }
}
