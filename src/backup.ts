import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface BackupConfigFileInput {
  readonly name: string
  readonly sourcePath: string
}

export interface BackupMetadata {
  readonly ok: true
  readonly backupId: string
  readonly reason: string
  readonly gitSha: string
  readonly createdAt: string
  readonly integrityCheck: 'ok' | 'not_applicable'
  readonly files: readonly string[]
}

export interface ListedBackupEntry {
  readonly backupId: string
  readonly reason: string
  readonly gitSha: string
  readonly createdAt: string
  readonly files: readonly string[]
}

export interface CreateBackupOptions {
  readonly backupsDir: string
  readonly reason: string
  readonly gitSha: string
  readonly dbPath?: string
  readonly db?: DatabaseSync
  readonly configFiles?: readonly BackupConfigFileInput[]
  readonly now?: () => string
  readonly requireContent?: boolean
}

export interface ExistingSqliteStartupState {
  readonly exists: boolean
  readonly nonEmpty: boolean
  readonly recordedGitSha: string | null
}

const SECRET_FILE_NAMES = new Set(['admin.token', 'auth.token'])

function canonicalPath(rawPath: string): string {
  const normalized = resolve(rawPath)
  if (!existsSync(normalized)) return normalized
  try {
    return realpathSync(normalized)
  } catch {
    return normalized
  }
}

function isInsideOrEqual(targetPath: string, containerDir: string): boolean {
  return targetPath === containerDir || targetPath.startsWith(`${containerDir}${sep}`)
}

function isForbiddenSecretPath(rawPath: string, backupsDir: string): boolean {
  const stateRoot = canonicalPath(resolve(backupsDir, '..'))
  const adminDir = canonicalPath(join(stateRoot, 'admin'))
  const workerTokensDir = canonicalPath(join(stateRoot, 'worker-tokens'))
  const candidates = [resolve(rawPath), canonicalPath(rawPath)]
  for (const candidate of candidates) {
    const parts = candidate.split(sep).filter(Boolean)
    const base = basename(candidate).toLowerCase()
    if (SECRET_FILE_NAMES.has(base) || base.endsWith('.token')) return true
    if (parts.some(part => part.toLowerCase() === 'worker-tokens')) return true
    if (isInsideOrEqual(candidate, adminDir) || isInsideOrEqual(candidate, workerTokensDir)) return true
  }
  return false
}

function assertSafeBackupEntryName(name: string): string {
  const trimmed = name.trim()
  if (
    !trimmed
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || trimmed.includes('\0')
    || trimmed === '.'
    || !/^[A-Za-z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(`备份文件名无效: ${name}`)
  }
  const lower = trimmed.toLowerCase()
  if (SECRET_FILE_NAMES.has(lower) || lower.endsWith('.token')) {
    throw new Error(`禁止将敏感令牌纳入备份: ${trimmed}`)
  }
  return trimmed
}

function sqlQuoteLiteral(value: string): string {
  if (value.includes('\0')) {
    throw new Error('SQLite 路径包含非法空字符')
  }
  return `'${value.replaceAll("'", "''")}'`
}

function sanitizeIdSegment(raw: string, fallback: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '_')
    .replace(/-{2,}/g, '-')
    .slice(0, maxLen)
    .replace(/^[_.-]+|[_.-]+$/g, '')
  return cleaned || fallback
}

function compactIsoTimestamp(iso: string): string {
  const parsed = Date.parse(iso)
  const d = Number.isNaN(parsed) ? new Date() : new Date(parsed)
  return d.toISOString().replace(/[-:]/g, '').replace('.', '')
}

function parseCompactIsoTimestamp(raw: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(raw)
  if (!m) return null
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`
}

export function verifySqliteIntegrity(snapshotDbPath: string): 'ok' {
  if (!existsSync(snapshotDbPath)) {
    throw new Error(`备份快照不存在: ${snapshotDbPath}`)
  }
  const ro = new DatabaseSync(snapshotDbPath, { readOnly: true })
  try {
    ro.exec('PRAGMA busy_timeout = 5000;')
    const rows = ro.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>
    const results = rows
      .map(row => String(row.integrity_check ?? Object.values(row)[0] ?? '').trim())
      .filter(Boolean)
    if (results.length !== 1 || results[0] !== 'ok') {
      throw new Error(`SQLite 备份完整性校验失败: ${results.join('; ') || '未知结果'}`)
    }
    return 'ok'
  } finally {
    ro.close()
  }
}

function isReadOnlyWalRecoveryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { errcode?: unknown; errstr?: unknown; message?: unknown }
  if (e.errcode === 264) return true
  const text = `${String(e.errstr ?? '')} ${String(e.message ?? '')}`.toLowerCase()
  return text.includes('readonly') || text.includes('recovery')
}

function openSqliteForBackupRead(dbPath: string): DatabaseSync {
  let ro: DatabaseSync | null = null
  try {
    ro = new DatabaseSync(dbPath, { readOnly: true })
    ro.exec('PRAGMA busy_timeout = 5000;')
    ro.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
    return ro
  } catch (error) {
    if (ro) {
      try { ro.close() } catch {}
    }
    const walPath = `${dbPath}-wal`
    const hasWal = existsSync(walPath) && statSync(walPath).size > 0
    if (hasWal && isReadOnlyWalRecoveryError(error)) {
      const rw = new DatabaseSync(dbPath)
      try {
        rw.exec('PRAGMA busy_timeout = 5000;')
        rw.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
        return rw
      } catch (rwErr) {
        try { rw.close() } catch {}
        throw rwErr
      }
    }
    throw error
  }
}

export function inspectExistingSqliteStartupSha(dbPath: string): ExistingSqliteStartupState {
  if (!dbPath || dbPath === ':memory:') {
    return { exists: false, nonEmpty: false, recordedGitSha: null }
  }
  if (!existsSync(dbPath)) {
    return { exists: false, nonEmpty: false, recordedGitSha: null }
  }
  const mainSize = statSync(dbPath).size
  const walPath = `${dbPath}-wal`
  const walSize = existsSync(walPath) ? statSync(walPath).size : 0
  if (mainSize === 0 && walSize === 0) {
    return { exists: true, nonEmpty: false, recordedGitSha: null }
  }
  const conn = openSqliteForBackupRead(dbPath)
  try {
    const tables = conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<Record<string, unknown>>
    if (tables.length === 0) {
      return { exists: true, nonEmpty: false, recordedGitSha: null }
    }
    const hasAggregate = tables.some(t => String(t.name ?? '') === 'sa_aggregate')
    if (!hasAggregate) {
      return { exists: true, nonEmpty: true, recordedGitSha: null }
    }
    const row = conn
      .prepare("SELECT value FROM sa_aggregate WHERE kind = 'runtime_meta' AND id = 'startup_git_sha'")
      .get() as Record<string, unknown> | undefined
    if (!row || typeof row.value !== 'string') {
      return { exists: true, nonEmpty: true, recordedGitSha: null }
    }
    try {
      const parsed = JSON.parse(row.value) as { gitSha?: unknown }
      const sha = typeof parsed.gitSha === 'string' && parsed.gitSha.trim() ? parsed.gitSha.trim() : null
      return { exists: true, nonEmpty: true, recordedGitSha: sha }
    } catch {
      return { exists: true, nonEmpty: true, recordedGitSha: null }
    }
  } finally {
    conn.close()
  }
}

function hasNonEmptySqliteFile(dbPath: string | undefined): boolean {
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) return false
  const mainSize = statSync(dbPath).size
  const walPath = `${dbPath}-wal`
  const walSize = existsSync(walPath) ? statSync(walPath).size : 0
  return mainSize > 0 || walSize > 0
}

export function createConsistencyBackup(options: CreateBackupOptions): BackupMetadata {
  const reason = options.reason.trim() || 'manual'
  const gitSha = options.gitSha.trim() || 'unknown'
  const createdAt = (options.now ?? (() => new Date().toISOString()))()
  const backupsDir = resolve(options.backupsDir)

  const shouldBackupDb = Boolean(
    options.db || hasNonEmptySqliteFile(options.dbPath),
  )
  const validatedConfigs: Array<{ readonly name: string; readonly sourcePath: string }> = []
  const seenNames = new Set<string>()
  for (const cfg of options.configFiles ?? []) {
    const safeName = assertSafeBackupEntryName(cfg.name)
    if (safeName === 'state.sqlite') {
      throw new Error('禁止通过配置项覆盖 state.sqlite 快照')
    }
    if (isForbiddenSecretPath(cfg.sourcePath, backupsDir)) {
      throw new Error(`禁止备份敏感文件: ${cfg.name}`)
    }
    if (!existsSync(cfg.sourcePath)) continue
    if (seenNames.has(safeName)) continue
    seenNames.add(safeName)
    validatedConfigs.push({ name: safeName, sourcePath: cfg.sourcePath })
  }

  if (options.requireContent !== false && !shouldBackupDb && validatedConfigs.length === 0) {
    throw new Error('未找到可备份的数据库或配置文件')
  }

  if (existsSync(backupsDir)) {
    const st = lstatSync(backupsDir)
    if (!st.isDirectory()) {
      throw new Error(`备份目录路径被非目录占用: ${backupsDir}`)
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(backupsDir, 0o700)
    }
  } else {
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    chmodSync(backupsDir, 0o700)
  }

  const tsPart = compactIsoTimestamp(createdAt)
  const shaPart = sanitizeIdSegment(gitSha, 'unknown', 24)
  const reasonPart = sanitizeIdSegment(reason, 'manual', 40)
  const randPart = randomBytes(4).toString('hex')
  const backupId = `${tsPart}--${shaPart}--${reasonPart}--${randPart}`
  const backupDir = join(backupsDir, backupId)

  mkdirSync(backupDir, { mode: 0o700 })
  chmodSync(backupDir, 0o700)

  const createdFiles: string[] = []
  const fileNames: string[] = []
  let integrityCheck: 'ok' | 'not_applicable' = 'not_applicable'

  try {
    if (shouldBackupDb) {
      if (options.dbPath && isForbiddenSecretPath(options.dbPath, backupsDir)) {
        throw new Error('禁止将敏感路径作为 SQLite 备份源')
      }
      const snapshotPath = join(backupDir, 'state.sqlite')
      createdFiles.push(snapshotPath, `${snapshotPath}-journal`, `${snapshotPath}-wal`, `${snapshotPath}-shm`)
      if (options.db) {
        options.db.exec(`VACUUM INTO ${sqlQuoteLiteral(snapshotPath)}`)
      } else if (options.dbPath) {
        const sourceConn = openSqliteForBackupRead(options.dbPath)
        try {
          sourceConn.exec(`VACUUM INTO ${sqlQuoteLiteral(snapshotPath)}`)
        } finally {
          sourceConn.close()
        }
      }
      chmodSync(snapshotPath, 0o600)
      integrityCheck = verifySqliteIntegrity(snapshotPath)
      fileNames.push('state.sqlite')
    }

    for (const cfg of validatedConfigs) {
      const destPath = join(backupDir, cfg.name)
      createdFiles.push(destPath)
      copyFileSync(cfg.sourcePath, destPath)
      chmodSync(destPath, 0o600)
      fileNames.push(cfg.name)
    }

    chmodSync(backupDir, 0o700)
    return {
      ok: true,
      backupId,
      reason,
      gitSha,
      createdAt,
      integrityCheck,
      files: fileNames,
    }
  } catch (error) {
    for (const filePath of createdFiles) {
      try {
        unlinkSync(filePath)
      } catch {}
    }
    try {
      rmdirSync(backupDir)
    } catch {}
    throw error
  }
}

export function listBackups(backupsDir: string): ListedBackupEntry[] {
  const dir = resolve(backupsDir)
  if (!existsSync(dir)) return []
  const st = lstatSync(dir)
  if (!st.isDirectory()) return []

  const entries: ListedBackupEntry[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const backupId = entry.name
    const fullDir = join(dir, backupId)
    const parts = backupId.split('--')
    const parsedTs = parts.length >= 4 ? parseCompactIsoTimestamp(parts[0]!) : null
    const gitSha = parts.length >= 4 ? parts[1]! : 'unknown'
    const reason = parts.length >= 4 ? parts.slice(2, -1).join('--') : 'unknown'
    let createdAt = parsedTs
    if (!createdAt) {
      try {
        createdAt = statSync(fullDir).mtime.toISOString()
      } catch {
        createdAt = new Date(0).toISOString()
      }
    }
    const files: string[] = []
    try {
      for (const item of readdirSync(fullDir, { withFileTypes: true })) {
        if (!item.isFile()) continue
        const lower = item.name.toLowerCase()
        if (SECRET_FILE_NAMES.has(lower) || lower.endsWith('.token')) continue
        files.push(item.name)
      }
    } catch {}
    files.sort()
    entries.push({
      backupId,
      reason,
      gitSha,
      createdAt,
      files,
    })
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.backupId.localeCompare(a.backupId))
  return entries
}
