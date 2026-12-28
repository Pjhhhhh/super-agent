/** @author Pjh */
import { existsSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type { AccessMode } from '../contracts.ts'
import {
  isDotGitRelativePath,
  isRelativeSafeWorkspacePath,
  isSafeGitRev,
  isSafeGitRevRange,
  isTokenSafeInsideWorkspace,
  stripSafeGitLeadingC,
} from './shell-helpers.ts'

export function isSafeReadOnlyPathArg(rawArg: string, workspaceDir: string): boolean {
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

export function isAllowedGitSegment(
  rawArgs: readonly string[],
  workspaceDir: string,
  accessMode: AccessMode = 'write',
): boolean {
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
