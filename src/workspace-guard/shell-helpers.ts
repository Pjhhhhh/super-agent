/** @author Pjh */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, resolve as resolvePath, sep } from 'node:path'
import { isNoWorkspace } from '../contracts.ts'
import { resolveCanonicalPath } from '../path-isolation.ts'

export const WORKER_CALLBACK_TOOL_NAMES = new Set([
  'sa_worker_report',
  'sa_worker_progress',
  'sa_worker_attention',
  'sa_worker_handback',
])
export const ALLOWED_NODE_LOADERS = new Set(['tsx', 'ts-node/esm'])
export const ALLOWED_NODE_TEST_EXT = /\.(?:js|mjs|cjs|ts|mts)$/i
export const SAFE_GIT_REV_PATTERN = /^[A-Za-z0-9._^~/-]+$/
export const SAFE_TEST_NAME_PATTERN = /^[A-Za-z0-9_.,:+\-*()[\]\s\u4e00-\u9fa5]+$/
export const FORBIDDEN_SCRIPT_FLAGS = new Set([
  '--require', '-r', '--import', '--loader', '--experimental-loader',
  '--eval', '-e', '--print', '-p', '--test-reporter', '--inspect', '--inspect-brk', '--env-file',
])

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

export function firstNonEmptyString(...candidates: readonly unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
  }
  return ''
}

export function extractMergedToolInput(
  params: Record<string, unknown>,
  toolCall: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...asRecord(params.args),
    ...asRecord(params.rawInput),
    ...asRecord(toolCall.args),
    ...asRecord(toolCall.rawInput),
  }
}

export function parseExactRouterToolRef(rawName: string): { server: string | null; tool: string } | null {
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

export function stripHarmlessStderrRedirect(commandLine: string): string {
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

export function detectUnsupportedShellSyntax(commandLine: string): string | null {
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

export function splitAndTokens(commandLine: string): string[][] | null {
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

export function normalizeForPlatformPathCompare(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p
}

export function resolveRealPathWithAncestors(rawPath: string, baseDir: string): string {
  return resolveCanonicalPath(rawPath, baseDir)
}

export function isTokenSafeInsideWorkspace(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.includes('..') || rawArg.startsWith('~') || rawArg.includes('\0')) return false
  if (rawArg === '.' || rawArg === './') return true
  const resolvedWs = resolvePath(workspaceDir)
  let realWs = resolvedWs
  try { realWs = realpathSync(resolvedWs) } catch {}
  const realTarget = resolveRealPathWithAncestors(rawArg, workspaceDir)
  return realTarget === realWs || realTarget.startsWith(realWs + sep)
}

export function isRelativeSafeWorkspacePath(rawArg: string, workspaceDir: string): boolean {
  if (!rawArg || rawArg.startsWith('/') || rawArg.startsWith('~') || rawArg.includes('..') || rawArg.includes('\0')) {
    return false
  }
  return isTokenSafeInsideWorkspace(rawArg, workspaceDir)
}

export function isSafeGitRev(rawRev: string): boolean {
  if (!rawRev || rawRev.startsWith('-') || rawRev.startsWith('/') || rawRev.includes('..')) return false
  return SAFE_GIT_REV_PATTERN.test(rawRev)
}

export function isSafeGitRevRange(rawRev: string): boolean {
  if (!rawRev || rawRev.startsWith('-') || rawRev.startsWith('/')) return false
  if (!rawRev.includes('..')) return isSafeGitRev(rawRev)
  const sepToken = rawRev.includes('...') ? '...' : '..'
  const parts = rawRev.split(sepToken)
  if (parts.length !== 2) return false
  return isSafeGitRev(parts[0]!) && isSafeGitRev(parts[1]!)
}

export function stripSafeGitLeadingC(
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

export function isAllowedNodeLoaderSpec(loader: string, workspaceDir: string): boolean {
  if (!loader || loader.includes('\0')) return false
  if (ALLOWED_NODE_LOADERS.has(loader)) return true
  return /\.(?:js|mjs|cjs|ts|mts)$/i.test(loader)
    && !/[*?[{]/.test(loader)
    && !isDotGitRelativePath(loader, workspaceDir)
    && isRelativeSafeWorkspacePath(loader, workspaceDir)
}

export function isSafePytestArgs(args: readonly string[], workspaceDir: string): boolean {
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

export function isSafeGoPackageArg(rawArg: string, workspaceDir: string): boolean {
  if (rawArg === './...' || rawArg === '.') return true
  const base = rawArg.endsWith('/...') ? rawArg.slice(0, -4) : rawArg
  if (!base || base.includes('..') || /[*?[{]/.test(base)) return false
  return !isDotGitRelativePath(base, workspaceDir) && isRelativeSafeWorkspacePath(base, workspaceDir)
}

export function isRecursiveRmSegment(tokens: readonly string[]): boolean {
  if (tokens[0] !== 'rm') return false
  for (const arg of tokens.slice(1)) {
    if (arg === '--') break
    if (arg === '--recursive') return true
    if (/^-[A-Za-z]*[rR][A-Za-z]*$/.test(arg)) return true
  }
  return false
}

export function hasRecursiveRmCommand(commandLine: string): boolean {
  const segments = splitAndTokens(commandLine.trim())
  if (segments) {
    return segments.some(isRecursiveRmSegment)
  }
  return /(?:^|&&|\s)rm\s+(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(?:\s|$)/.test(commandLine)
}

export function isExactWorkerCallbackTool(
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

export function isAllowedTestNamePattern(pattern: string): boolean {
  if (!pattern || /(?:data:|file:)/i.test(pattern)) return false
  return SAFE_TEST_NAME_PATTERN.test(pattern)
}

export function isInsideDotGitDir(realTarget: string, realWs: string): boolean {
  const gitDir = normalizeForPlatformPathCompare(join(realWs, '.git'))
  const target = normalizeForPlatformPathCompare(realTarget)
  return target === gitDir || target.startsWith(gitDir + sep)
}

export function isDotGitRelativePath(rawArg: string, workspaceDir?: string): boolean {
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

export function isAllowedNodeTestArg(rawArg: string, workspaceDir: string): boolean {
  if (!isTokenSafeInsideWorkspace(rawArg, workspaceDir) || isDotGitRelativePath(rawArg, workspaceDir)) return false
  if (ALLOWED_NODE_TEST_EXT.test(rawArg)) return true
  const resolvedTarget = isAbsolute(rawArg) ? resolvePath(rawArg) : resolvePath(workspaceDir, rawArg)
  try {
    return statSync(resolvedTarget).isDirectory()
  } catch {
    return false
  }
}

export function isSafeLocalScriptArg(rawArg: string, workspaceDir: string): boolean {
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
