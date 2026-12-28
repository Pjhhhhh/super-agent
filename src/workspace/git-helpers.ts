/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isNoWorkspace } from '../contracts.ts'
import { resolveCanonicalPath } from '../path-isolation.ts'

export const SEMANTIC_BRANCH_PREFIX_RE = /^(feat|fix|docs|refactor|chore|test)\/[a-z0-9][a-z0-9._/-]*$/i
export const CONFLICT_PORCELAIN_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

export function normalizeExistingOrResolved(targetPath: string): string {
  const trimmed = targetPath.trim()
  if (!trimmed) throw new Error('工作目录不能为空')
  return resolveCanonicalPath(trimmed, process.cwd(), { throwNonEnoent: true })
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function sanitizeSegment(raw: string, field: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed === '.') {
    throw new Error(`${field} 包含非法路径字符: ${raw}`)
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new Error(`${field} 格式无效: ${raw}`)
  }
  return trimmed
}

export function sanitizeBranchSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  if (!slug) throw new Error(`分支标识无效: ${raw}`)
  return slug
}

export function validateBranchName(branchName: string): string {
  const trimmed = branchName.trim()
  if (
    !SEMANTIC_BRANCH_PREFIX_RE.test(trimmed)
    || trimmed.includes('..')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.lock')
    || trimmed.includes('//')
  ) {
    throw new Error(`语义分支名无效（须符合 feat|fix|docs|refactor|chore|test/<slug>）: ${branchName}`)
  }
  return trimmed
}

export function atomicWriteJson(targetPath: string, payload: unknown): void {
  const parentDir = dirname(targetPath)
  mkdirSync(parentDir, { recursive: true })
  const tempPath = join(parentDir, `.sa-tmp-${process.pid}-${randomUUID()}.json`)
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tempPath, targetPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

export function extractStderrText(stderr: Buffer | string | undefined): string {
  if (typeof stderr === 'string') return stderr.trim()
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8').trim()
  return ''
}

export function parsePorcelainStatus(stdout: string): {
  readonly dirty: boolean
  readonly files: readonly string[]
  readonly conflicts: readonly string[]
} {
  const lines = stdout.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.length > 0)
  const conflicts = lines.filter(line => CONFLICT_PORCELAIN_CODES.has(line.slice(0, 2)))
  return { dirty: lines.length > 0, files: lines, conflicts }
}

export function parsePorcelainPath(line: string): { readonly code: string; readonly path: string } {
  const code = line.slice(0, 2)
  let path = line.slice(3).trim()
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
  return { code, path: path.replace(/\/+$/, '') }
}

export function isManagedWorktreeNodeModulesSymlink(workspaceDir: string, mainTopLevelDir?: string): boolean {
  const nmPath = join(workspaceDir, 'node_modules')
  try {
    if (!lstatSync(nmPath).isSymbolicLink()) return false
    let mainDir = mainTopLevelDir
    if (!mainDir) {
      const lines = execFileSync('git', ['-C', workspaceDir, 'rev-parse', '--git-common-dir', '--git-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
      }).split('\n').map(l => l.trim()).filter(Boolean)
      if (lines.length < 2) return false
      const commonDir = normalizeExistingOrResolved(resolve(workspaceDir, lines[0]!))
      const gitDir = normalizeExistingOrResolved(resolve(workspaceDir, lines[1]!))
      if (gitDir === commonDir || basename(commonDir) !== '.git') return false
      mainDir = dirname(commonDir)
    }
    return realpathSync(nmPath) === realpathSync(join(mainDir, 'node_modules'))
  } catch {
    return false
  }
}

export function filterManagedPorcelainFiles(
  workspaceDir: string,
  files: readonly string[],
  mainTopLevelDir?: string,
): string[] {
  const withoutDsStore = files.filter(line => {
    const parsed = parsePorcelainPath(line)
    return !((parsed.code === '??' || parsed.code === '!!') && basename(parsed.path) === '.DS_Store')
  })
  if (!withoutDsStore.some(f => parsePorcelainPath(f).path === 'node_modules')) return withoutDsStore
  if (!isManagedWorktreeNodeModulesSymlink(workspaceDir, mainTopLevelDir)) return withoutDsStore
  return withoutDsStore.filter(line => {
    const parsed = parsePorcelainPath(line)
    return !((parsed.code === '??' || parsed.code === '!!') && parsed.path === 'node_modules')
  })
}

export function countUserDirtyWorktreeFiles(workspaceDir: string): number {
  if (!workspaceDir || isNoWorkspace(workspaceDir) || !existsSync(workspaceDir)) return 0
  try {
    const out = execFileSync('git', ['-C', workspaceDir, 'status', '--porcelain', '--untracked-files=all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    })
    return filterManagedPorcelainFiles(workspaceDir, parsePorcelainStatus(out).files).length
  } catch {
    return 0
  }
}
