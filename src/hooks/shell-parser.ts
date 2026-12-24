import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_AWAIT_OUTBOX_ENV_NAMES,
  AWAIT_OUTBOX_BOOL_FLAGS,
  AWAIT_OUTBOX_VALUE_FLAGS,
  DANGEROUS_ENV_NAME,
  isRecord,
  POLICY_READ_VALUE_FLAGS,
  READ_ONLY_GIT_SUBCOMMANDS,
  READ_VALUE_FLAGS,
  SAFE_READ_COMMANDS,
  STATUS_BOOL_FLAGS,
  STATUS_VALUE_FLAGS,
  WATCHDOG_READ_BOOL_FLAGS,
  WATCHDOG_READ_VALUE_FLAGS,
} from './types.ts'

export const TRUSTED_CLI_SCRIPT = (() => {
  const raw = fileURLToPath(new URL('../../bin/super-agent.mjs', import.meta.url))
  try { return realpathSync(raw) } catch { return resolve(raw) }
})()

export const TRUSTED_CLI_TS = (() => {
  const raw = fileURLToPath(new URL('../cli.ts', import.meta.url))
  try { return realpathSync(raw) } catch { return resolve(raw) }
})()

const TRUSTED_NODE_PATH = resolve(process.execPath)
export const TRUSTED_NODE_BIN = (() => {
  try { return realpathSync(TRUSTED_NODE_PATH) } catch { return TRUSTED_NODE_PATH }
})()

const TRUSTED_GIT_BINS = new Set(
  ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'].flatMap(p => {
    try { return [p, realpathSync(p)] } catch { return [p] }
  }),
)

interface ParsedTrustedCliArgs {
  readonly positionals: string[]
  readonly seenValues: Map<string, string>
  readonly seenBools: Set<string>
}

export function canonicalizePath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  const abs = trimmed.startsWith('/') ? resolve(trimmed) : resolve(baseDir, trimmed)
  if (existsSync(abs)) {
    try { return realpathSync(abs) } catch { return abs }
  }
  const trailing: string[] = []
  let current = abs
  while (true) {
    const parent = dirname(current)
    if (parent === current) break
    trailing.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      try { return join(realpathSync(current), ...trailing) } catch { return abs }
    }
  }
  return abs
}

export function extractWriteTargets(toolName: string, args: Record<string, unknown>): string[] {
  if (toolName === 'ApplyPatch' || toolName === 'apply_patch') {
    const patchText = typeof args.patch === 'string' ? args.patch : (typeof args.input === 'string' ? args.input : '')
    const targets: string[] = []
    const regex = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$|^\*\*\*\s+Move\s+to:\s+(.+)$/gm
    let match = regex.exec(patchText)
    while (match !== null) {
      const target = (match[1] ?? match[2] ?? '').trim()
      if (target) targets.push(target)
      match = regex.exec(patchText)
    }
    return targets
  }
  const paths: string[] = []
  for (const key of ['TargetFile', 'Path', 'file_path', 'path', 'notebook_path', 'destination', 'source']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) paths.push(val.trim())
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!isRecord(item)) continue
      const p = item.file_path ?? item.Path
      if (typeof p === 'string' && p.trim()) paths.push(p.trim())
    }
  }
  return paths
}

export function extractAllPathArgs(toolName: string, args: Record<string, unknown>): string[] {
  const paths = [...extractWriteTargets(toolName, args)]
  for (const key of [
    'AbsolutePath', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'DirPath', 'RootDir',
    'File', 'FilePath', 'Directory', 'directory', 'cwd', 'Cwd', 'target', 'target_file',
  ]) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) paths.push(val.trim())
  }
  return paths
}

export function isSafeArtifact(canonicalTarget: string, sessionId: string): boolean {
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/')) return false
  const home = homedir()
  const prefixes = [
    canonicalizePath(join(home, '.gemini', 'antigravity', 'brain', sessionId), home),
    canonicalizePath(join(home, '.gemini', 'antigravity-cli', 'brain', sessionId), home),
  ]
  return prefixes.some(p => canonicalTarget === p || canonicalTarget.startsWith(`${p}/`))
}

export function parseShellSegments(commandLine: string): string[][] | null {
  const segments: string[][] = []
  let curSeg: string[] = []
  let cur = ''
  let inToken = false
  let quote = ''
  const flushToken = (): void => {
    if (!inToken) return
    curSeg.push(cur)
    cur = ''
    inToken = false
  }
  const flushSegment = (): void => {
    flushToken()
    if (curSeg.length > 0) {
      segments.push(curSeg)
      curSeg = []
    }
  }
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]
    if (quote === "'") {
      if (ch === '\n' || ch === '\r') return null
      if (ch === "'") {
        quote = ''
        continue
      }
      cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\n' || ch === '\r') return null
      if (ch === '"') {
        quote = ''
        continue
      }
      if (ch === '`') return null
      if (ch === '$' && commandLine[i + 1] === '(') return null
      if (ch === '\\' && i + 1 < commandLine.length && ['"', '\\', '$', '`'].includes(commandLine[i + 1])) {
        cur += commandLine[++i]
        continue
      }
      cur += ch
      continue
    }
    if (ch === '\n' || ch === '\r') {
      flushSegment()
      continue
    }
    if (ch === '#' && !inToken) {
      return null
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    if (ch === '`' || ((ch === '$' || ch === '<' || ch === '>' || ch === '=') && commandLine[i + 1] === '(')) {
      return null
    }
    if (ch === ';') {
      flushSegment()
      continue
    }
    if (ch === '|') {
      if (commandLine[i + 1] === '|') i += 1
      flushSegment()
      continue
    }
    if (ch === '&') {
      if (commandLine[i + 1] === '&') {
        i += 1
        flushSegment()
        continue
      }
      return null
    }
    if (ch === '<') return null
    if (ch === '>') {
      if (inToken && /^\d+$/.test(cur)) {
        cur = ''
        inToken = false
      } else {
        flushToken()
      }
      const isAppend = commandLine[i + 1] === '>'
      if (isAppend) i += 1
      if (!isAppend && commandLine[i + 1] === '&') {
        let j = i + 2
        while (j < commandLine.length && /\d/.test(commandLine[j])) j += 1
        const nextCh = commandLine[j]
        if (j === i + 2 || (nextCh !== undefined && !/[\s;|&]/.test(nextCh))) return null
        i = j - 1
        continue
      }
      let j = i + 1
      while (j < commandLine.length && /[ \t]/.test(commandLine[j])) j += 1
      const target = '/dev/null'
      const endPos = j + target.length
      const nextCh = commandLine[endPos]
      if (commandLine.slice(j, endPos) !== target || (nextCh !== undefined && !/[\s;|&]/.test(nextCh))) {
        return null
      }
      i = endPos - 1
      continue
    }
    if (ch === "'" || ch === '"') {
      inToken = true
      quote = ch
      continue
    }
    if (ch === '\\') {
      if (i + 1 >= commandLine.length) return null
      if (commandLine[i + 1] === '\n') {
        i += 1
        continue
      }
      if (commandLine[i + 1] === '\r' && commandLine[i + 2] === '\n') {
        i += 2
        continue
      }
      inToken = true
      cur += commandLine[++i]
      continue
    }
    inToken = true
    cur += ch
  }
  if (quote) return null
  flushSegment()
  return segments
}

function parseTrustedCliArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): ParsedTrustedCliArgs | null {
  const positionals: string[] = []
  const seenValues = new Map<string, string>()
  const seenBools = new Set<string>()
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (boolFlags.has(arg)) {
      seenBools.add(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= args.length || !args[i + 1]) return null
      seenValues.set(arg, args[++i])
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0 && valueFlags.has(arg.slice(0, eqIdx)) && arg.slice(eqIdx + 1).length > 0) {
      seenValues.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1))
      continue
    }
    if (arg.startsWith('-')) return null
    positionals.push(arg)
  }
  return { positionals, seenValues, seenBools }
}

function resolveTrustedAbsolutePath(rawPath: string | undefined): string | null {
  if (!rawPath || !isAbsolute(rawPath)) return null
  try { return realpathSync(rawPath) } catch { return null }
}

function hasOnlyAllowedSuperAgentEnvs(tokens: readonly string[], idx: number): boolean {
  for (let k = 0; k < idx; k += 1) {
    const eqIdx = tokens[k].indexOf('=')
    if (eqIdx <= 0 || !ALLOWED_AWAIT_OUTBOX_ENV_NAMES.has(tokens[k].slice(0, eqIdx))) return false
  }
  return true
}

export function isTrustedAwaitOutboxSegment(tokens: readonly string[], idx: number): boolean {
  if (!hasOnlyAllowedSuperAgentEnvs(tokens, idx)) return false
  const cmdRaw = tokens[idx]
  const scriptArg = tokens[idx + 1]
  const subCmd = tokens[idx + 2]
  if (!cmdRaw || !scriptArg || subCmd !== 'await-outbox') return false
  if (resolveTrustedAbsolutePath(cmdRaw) !== TRUSTED_NODE_BIN) return false
  if (resolveTrustedAbsolutePath(scriptArg) !== TRUSTED_CLI_SCRIPT) return false
  const parsed = parseTrustedCliArgs(tokens.slice(idx + 3), AWAIT_OUTBOX_VALUE_FLAGS, AWAIT_OUTBOX_BOOL_FLAGS)
  return Boolean(parsed && parsed.positionals.length === 0)
}

export function isTrustedSuperAgentReadOnlySegment(tokens: readonly string[], idx: number): boolean {
  if (!hasOnlyAllowedSuperAgentEnvs(tokens, idx)) return false
  const cmdRaw = tokens[idx]
  if (!cmdRaw) return false
  let subCmd = ''
  let rest: readonly string[] = []
  if (
    resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_NODE_BIN
    && resolveTrustedAbsolutePath(tokens[idx + 1]) === TRUSTED_CLI_SCRIPT
  ) {
    subCmd = tokens[idx + 2] ?? ''
    rest = tokens.slice(idx + 3)
  } else if (resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_CLI_SCRIPT) {
    subCmd = tokens[idx + 1] ?? ''
    rest = tokens.slice(idx + 2)
  } else {
    return false
  }
  if (subCmd === 'status') {
    const parsed = parseTrustedCliArgs(rest, STATUS_VALUE_FLAGS, STATUS_BOOL_FLAGS)
    return Boolean(parsed && parsed.positionals.length === 0)
  }
  if (subCmd === 'read') {
    const parsed = parseTrustedCliArgs(rest, READ_VALUE_FLAGS, new Set())
    return Boolean(parsed && parsed.positionals.length === 1 && parsed.positionals[0].trim().length > 0)
  }
  if (subCmd === 'policy') {
    const parsed = parseTrustedCliArgs(rest, POLICY_READ_VALUE_FLAGS, new Set())
    if (!parsed) return false
    return parsed.positionals.length === 0 || (parsed.positionals.length === 1 && parsed.positionals[0] === 'status')
  }
  if (subCmd === 'watchdog') {
    const parsed = parseTrustedCliArgs(rest, WATCHDOG_READ_VALUE_FLAGS, WATCHDOG_READ_BOOL_FLAGS)
    if (!parsed || parsed.positionals.length !== 0) return false
    const hasExplain = parsed.seenValues.has('--explain')
    const hasHistory = parsed.seenBools.has('--policy-history')
    return hasExplain !== hasHistory
  }
  return false
}

export function isTrustedSuperAgentBackupSegment(tokens: readonly string[], idx: number, homeDir: string): boolean {
  if (idx !== 0 || !homeDir) return false
  const cmdRaw = tokens[0]
  if (!cmdRaw) return false
  let rest: readonly string[] | null = null
  if (
    resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_NODE_BIN
    && resolveTrustedAbsolutePath(tokens[1]) === TRUSTED_CLI_SCRIPT
    && tokens[2] === 'backup'
  ) {
    rest = tokens.slice(3)
  } else if (resolveTrustedAbsolutePath(cmdRaw) === TRUSTED_CLI_SCRIPT && tokens[1] === 'backup') {
    rest = tokens.slice(2)
  } else {
    return false
  }
  const boundHomeCanon = canonicalizePath(homeDir, homeDir)
  let seenList = false
  let seenReason = false
  let seenHome = false
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--list') {
      if (seenList) return false
      seenList = true
      continue
    }
    if (arg === '--reason' || arg.startsWith('--reason=')) {
      if (seenReason) return false
      const val = arg === '--reason' ? rest[++i] : arg.slice('--reason='.length)
      if (!val || !val.trim() || val.startsWith('-') || /[$*?[\]{}~\r\n]/.test(val)) return false
      seenReason = true
      continue
    }
    if (arg === '--home' || arg.startsWith('--home=')) {
      if (seenHome) return false
      const val = arg === '--home' ? rest[++i] : arg.slice('--home='.length)
      if (!val || !isAbsolute(val) || /[$*?[\]{}~\r\n]/.test(val)) return false
      if (canonicalizePath(val, homeDir) !== boundHomeCanon) return false
      seenHome = true
      continue
    }
    return false
  }
  if (seenList && seenReason) return false
  return true
}

export function isTrustedWorktreeRemoveSegment(
  tokens: readonly string[],
  idx: number,
  homeDir: string,
  currentBaseDir: string,
): boolean {
  if (idx !== 0 || !homeDir || tokens.length < 4) return false
  const cmdRaw = tokens[0]
  if (cmdRaw !== 'git') {
    const resolvedGit = resolveTrustedAbsolutePath(cmdRaw)
    if (!resolvedGit || !TRUSTED_GIT_BINS.has(resolvedGit)) return false
  }
  const homeDirCanon = canonicalizePath(homeDir, homeDir)
  const worktreesDirCanon = canonicalizePath(join(homeDir, 'worktrees'), homeDir)
  let repoBase = currentBaseDir
  let pos = 1
  while (pos < tokens.length && tokens[pos] === '-C') {
    const repoArg = tokens[pos + 1]
    if (!repoArg || /[$*?[\]{}\r\n]/.test(repoArg)) return false
    const repoExpanded = expandHomeVars(repoArg, homeDir)
    if (!repoExpanded || repoExpanded.includes('$') || repoExpanded.includes('~')) return false
    const repoCanon = canonicalizePath(repoExpanded, repoBase)
    if (isPathInsideOrEqual(repoCanon, homeDirCanon)) return false
    repoBase = repoCanon
    pos += 2
  }
  if (tokens[pos] !== 'worktree' || tokens[pos + 1] !== 'remove') return false
  const rest = tokens.slice(pos + 2)
  let targetRaw = ''
  let afterDoubleDash = false
  for (const arg of rest) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && (arg === '-f' || arg === '--force')) {
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) return false
    if (targetRaw) return false
    targetRaw = arg
  }
  if (!targetRaw || targetRaw.includes('..') || /[$*?[\]{}\r\n]/.test(targetRaw)) return false
  const targetExpanded = expandHomeVars(targetRaw, homeDir)
  if (!targetExpanded || targetExpanded.includes('$') || targetExpanded.includes('~') || targetExpanded.includes('..')) {
    return false
  }
  const targetCanon = canonicalizePath(targetExpanded, repoBase)
  return targetCanon !== worktreesDirCanon && targetCanon.startsWith(`${worktreesDirCanon}/`)
}

export function isPathInsideOrEqual(targetPath: string, protectedPath: string): boolean {
  return targetPath === protectedPath || targetPath.startsWith(`${protectedPath}/`)
}

export function expandHomeVars(
  rawPath: string,
  homeDir: string,
  envMap: ReadonlyMap<string, string> | null = null,
): string {
  const userHome = homedir()
  let out = rawPath
    .replace(/\$\{SUPER_AGENT_HOME\}/g, homeDir)
    .replace(/\$SUPER_AGENT_HOME\b/g, homeDir)
    .replace(/\$\{HOME\}/g, userHome)
    .replace(/\$HOME\b/g, userHome)
    .replace(/(^|[\s"'=:<>&|;(])~(?=\/|$|[\s"'<>|;&)])/g, `$1${userHome}`)
  if (envMap && envMap.size > 0) {
    out = out
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k: string) => (envMap.has(k) ? (envMap.get(k) ?? m) : m))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\b/g, (m, k: string) => (envMap.has(k) ? (envMap.get(k) ?? m) : m))
  }
  return out
}

export function stripShellQuotesAndEscapes(text: string): string {
  return text.replace(/\\\r?\n/g, '').replace(/\\(.)/g, '$1').replace(/["']/g, '')
}

function isSuperAgentCliToken(token: string, baseDir: string): boolean {
  if (!token || token.startsWith('-')) return false
  const base = basename(token)
  if (base === 'super-agent' || base === 'super-agent.mjs') return true
  const absResolved = resolveTrustedAbsolutePath(token)
  if (absResolved === TRUSTED_CLI_SCRIPT || absResolved === TRUSTED_CLI_TS) return true
  const canon = baseDir ? canonicalizePath(token, baseDir) : canonicalizePath(token, homedir())
  if (canon === TRUSTED_CLI_SCRIPT || canon === TRUSTED_CLI_TS) return true
  const normalized = canon.replaceAll('\\', '/')
  return normalized.endsWith('/bin/super-agent.mjs') || normalized.endsWith('/src/cli.ts')
}

export function extractSuperAgentSubcommandFromTokens(tokens: readonly string[], idx: number, baseDir = ''): string {
  if (idx >= tokens.length) return ''
  const cmdTok = tokens[idx]
  const baseCmd = basename(cmdTok)
  let afterScript = -1
  if (isSuperAgentCliToken(cmdTok, baseDir)) {
    afterScript = idx + 1
  } else if (
    baseCmd === 'node'
    || resolveTrustedAbsolutePath(cmdTok) === TRUSTED_NODE_BIN
    || baseCmd === 'tsx'
    || baseCmd === 'npx'
    || baseCmd === 'pnpm'
    || baseCmd === 'npm'
    || baseCmd === 'bun'
  ) {
    for (let j = idx + 1; j < tokens.length; j++) {
      if (isSuperAgentCliToken(tokens[j], baseDir)) {
        afterScript = j + 1
        break
      }
    }
  }
  if (afterScript < 0 || afterScript >= tokens.length) return ''
  for (let j = afterScript; j < tokens.length; j++) {
    const t = tokens[j]
    if (t === '--home' || t === '--settings' || t === '--workspace' || t === '--surface' || t === '--session' || t === '--reason') {
      j++
      continue
    }
    if (t.startsWith('-')) continue
    return t
  }
  return ''
}

export function isReadOnlyShell(commandLine: string, homeDir = ''): boolean {
  const trimmed = commandLine.trim()
  if (!trimmed) return true
  const segments = parseShellSegments(trimmed)
  if (!segments) return false
  for (const tokens of segments) {
    let idx = 0
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      const envName = tokens[idx].slice(0, tokens[idx].indexOf('='))
      if (DANGEROUS_ENV_NAME.test(envName)) return false
      idx++
    }
    const cmdRaw = tokens[idx]
    if (!cmdRaw) return false
    if (isTrustedAwaitOutboxSegment(tokens, idx)) continue
    if (isTrustedSuperAgentReadOnlySegment(tokens, idx)) continue
    if (homeDir && isTrustedSuperAgentBackupSegment(tokens, idx, homeDir)) continue
    const cmd = basename(cmdRaw)
    if (cmd === 'git') {
      const sub = tokens[idx + 1] ?? ''
      if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
      if (sub === 'branch' && tokens.slice(idx + 2).some(t => /^-[dDmMcC]/.test(t))) return false
      continue
    }
    if (cmd === 'find') {
      if (tokens.slice(idx + 1).some(t => /^-?(?:delete|exec|execdir|ok|okdir|fprint)/.test(t))) return false
      continue
    }
    if (cmd === 'sed') {
      if (tokens.slice(idx + 1).some(t => /^-[A-Za-z]*i/.test(t))) return false
      continue
    }
    if (!SAFE_READ_COMMANDS.has(cmd)) return false
  }
  return true
}
