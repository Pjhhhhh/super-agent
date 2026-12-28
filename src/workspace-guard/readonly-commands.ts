/** @author Pjh */
import { isNoWorkspace } from '../contracts.ts'
import { evaluateReadOnlyPipeExpression } from '../read-only-pipe.ts'
import { isAllowedGitSegment, isSafeReadOnlyPathArg } from './git-rules.ts'
import { isTokenSafeInsideWorkspace, splitAndTokens, stripSafeGitLeadingC } from './shell-helpers.ts'

export const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'branch',
  'ls-files',
  'describe',
])
export const FORBIDDEN_FIND_FLAGS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls', '-files0-from',
])
export const ALLOWED_FIND_SIMPLE_FLAGS = new Set([
  '-not', '!', '-a', '-and', '-o', '-or', '-print', '-print0', '-prune', '-empty',
])
export const ALLOWED_SEARCH_LONG_FLAGS = new Set([
  '--line-number', '--ignore-case', '--fixed-strings', '--files-with-matches',
  '--count', '--only-matching', '--hidden', '--no-ignore', '--files',
])

export function isAllowedReadOnlySegment(tokens: readonly string[], workspaceDir: string): boolean {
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

export function isScopedReadOnlyWorkspaceCommandAllowed(commandLine: string, workspaceDir: string): boolean {
  if (!workspaceDir || isNoWorkspace(workspaceDir) || /[\n\r\0]/.test(commandLine)) return false
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  const segments = splitAndTokens(trimmed)
  return segments && segments.length > 0
    ? segments.every(tokens => isAllowedReadOnlySegment(tokens, workspaceDir))
    : evaluateReadOnlyPipeExpression(trimmed, isAllowedReadOnlySegment, workspaceDir)
}
