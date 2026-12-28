/** @author Pjh */
import { isNoWorkspace, type AccessMode, type GitDeliveryMode } from '../contracts.ts'
import { SENSITIVE_STATE_TOKEN_PATTERN, canonicalizePath } from '../path-isolation.ts'
import { isAllowedGitSegment } from './git-rules.ts'
import { isAllowedReadOnlySegment } from './readonly-commands.ts'
import {
  isAllowedNodeLoaderSpec,
  isAllowedNodeTestArg,
  isAllowedTestNamePattern,
  isDotGitRelativePath,
  isRelativeSafeWorkspacePath,
  isSafeGoPackageArg,
  isSafeLocalScriptArg,
  isSafePytestArgs,
  isTokenSafeInsideWorkspace,
  splitAndTokens,
} from './shell-helpers.ts'

export const FORBIDDEN_NPM_RUN_SCRIPTS = new Set(['publish', 'login', 'adduser', 'token', 'config'])
export const ALLOWED_NPX_LOCAL_TOOLS = new Set(['tsc', 'tsx', 'vitest', 'jest', 'eslint', 'prettier', 'biome'])
export const ALLOWED_TSC_BOOL_FLAGS = new Set([
  '--noEmit',
  '--pretty',
  '--skipLibCheck',
  '--strict',
  '--declaration',
  '--sourceMap',
  '--build',
  '--listFiles',
  '--diagnostics',
  '--extendedDiagnostics',
])
export const ALLOWED_GIT_DELIVERY_MODES = new Set<GitDeliveryMode>([
  'local_only',
  'push_pr',
  'auto_merge_authorized',
])

export function isCodexWriteCommandAutoApproved(input: {
  readonly command: unknown
  readonly cwd?: unknown
  readonly workspaceDir: string
  readonly gitDeliveryMode?: GitDeliveryMode
}): boolean {
  const rawCmd = Array.isArray(input.command)
    ? input.command.map(String).join(' ')
    : (typeof input.command === 'string' ? input.command : '')
  const cmdToCheck = rawCmd.trim().replace(/^\/bin\/(?:z?sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/, '$2').trim() || rawCmd.trim()
  if (!cmdToCheck) return false
  const reqCwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : input.workspaceDir
  try {
    const cReq = canonicalizePath(reqCwd, 'cwd')
    const cWs = canonicalizePath(input.workspaceDir, 'workspaceDir')
    if (cReq !== cWs && !cReq.startsWith(cWs + '/')) return false
  } catch {
    return false
  }
  if (/(?:^|[\s;&])rm(?:\s|$)/.test(cmdToCheck) || /\bgit\s+(?:push|reset|clean|rebase|checkout|switch)\b|\s--force\b/.test(cmdToCheck)) return false
  return isScopedLocalWorktreeCommandAllowed(cmdToCheck, reqCwd, 'write', input.gitDeliveryMode ?? 'local_only')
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
