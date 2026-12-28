/** @author Pjh */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Domain } from '../src/domain.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const full = join(REPO_ROOT, dir)
  if (!existsSync(full)) return []
  const out: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(rel, exts))
    } else if (exts.some(ext => rel.endsWith(ext))) {
      out.push(rel)
    }
  }
  return out.sort()
}

function countCommentsAndSuppressions(files: readonly string[]): {
  readonly commentLines: number
  readonly suppressions: readonly string[]
} {
  let commentLines = 0
  const suppressions: string[] = []
  for (const rel of files) {
    const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
    let inBlock = false
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!
      const trimmed = raw.trim()
      if (
        rel !== 'verification/repo-invariants.test.ts' &&
        /@ts-ignore|@ts-expect-error|eslint-disable/.test(trimmed)
      ) {
        suppressions.push(`${rel}:${i + 1}: ${trimmed}`)
      }
      if (inBlock) {
        commentLines++
        if (trimmed.includes('*/')) inBlock = false
        continue
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('/*')) {
        commentLines++
        if (trimmed.startsWith('/*') && !trimmed.includes('*/')) inBlock = true
      } else if (/[^:]\/\/\s/.test(raw)) {
        commentLines++
      }
    }
  }
  return { commentLines, suppressions }
}

test('repo-invariants: src/bin 与 verification 零抑制注释', () => {
  const srcBinFiles = [...walkFiles('src', ['.ts']), ...walkFiles('bin', ['.mjs'])]
  const srcBin = countCommentsAndSuppressions(srcBinFiles)
  assert.deepEqual(
    srcBin.suppressions,
    [],
    `src/ 与 bin/ 发现被禁止的抑制注释: ${srcBin.suppressions.join('; ')}`,
  )

  const verificationFiles = walkFiles('verification', ['.ts', '.mjs'])
  const verification = countCommentsAndSuppressions(verificationFiles)
  assert.deepEqual(
    verification.suppressions,
    [],
    `verification/ 发现被禁止的抑制注释: ${verification.suppressions.join('; ')}`,
  )
})

test('repo-invariants: 正式文档相对链接、架构图资产与 README 模块索引均有效可达', () => {
  const markdownDocs = [
    'README.md',
    'AGENTS.md',
    'GLOSSARY.md',
    ...walkFiles('docs', ['.md']).filter(p => !p.startsWith('docs/research/')),
  ]
  const brokenLinks: string[] = []
  const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g

  for (const rel of markdownDocs) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const baseDir = dirname(join(REPO_ROOT, rel))
    let match: RegExpExecArray | null
    while ((match = linkPattern.exec(text)) !== null) {
      const target = match[1]!.trim()
      if (
        !target ||
        target.startsWith('#') ||
        /^(?:https?:|mailto:|ui:\/\/)/i.test(target)
      ) {
        continue
      }
      const cleanPath = target.split('#')[0]!.split('?')[0]!
      if (!cleanPath) continue
      const resolved = resolve(baseDir, cleanPath)
      if (!existsSync(resolved)) {
        brokenLinks.push(`${rel} -> ${target}`)
      }
    }
  }
  assert.deepEqual(brokenLinks, [], `发现断链: ${brokenLinks.join(', ')}`)

  for (const asset of [
    'docs/assets/architecture.svg',
    'docs/assets/architecture-dark.svg',
    'docs/assets/architecture.html',
  ]) {
    const full = join(REPO_ROOT, asset)
    assert.ok(existsSync(full), `缺少架构图资产: ${asset}`)
    assert.ok(statSync(full).size > 0, `架构图资产为空: ${asset}`)
  }

  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
  assert.ok(
    !/[├└]──\s/.test(readme),
    'README.md 应保持面向读者的简洁概览，禁止堆砌源码目录树清单',
  )
})

test('repo-invariants: 正式现状文档与架构图不包含已过时分支、波次过程残留或已移除功能表述', () => {
  const statusDocs = [
    'README.md',
    'AGENTS.md',
    'GLOSSARY.md',
    'docs/USER-GUIDE.md',
    'docs/ARCHITECTURE.md',
    'docs/IMPLEMENTATION-STATUS.md',
    'docs/INVARIANTS-AND-BOUNDARIES.md',
    'docs/LOCAL-ACCEPTANCE.md',
    'docs/ASSIGNMENT-POLICY.md',
    'docs/LOCAL-RELIABILITY-PLAN.md',
    'docs/assets/architecture.svg',
    'docs/assets/architecture-dark.svg',
  ]
  const forbiddenPatterns = [
    /Wave 6/i,
    /\.scratch\/sa-full\b/,
    /\bfeat\/sa-full-local\b/,
    /技能可用性/,
    /AGY App Worker 池/,
    /三端对口\s*`?Worker`?\s*池/,
    /10\s*\/\s*10\s*\/\s*10/,
    /foreground-workbench/,
    /reviewVerdict/,
    /pending_review/,
    /结构化复核门禁/,
    /A2A\/Exchange/,
    /Router \(Main Session\)/,
    /12 HTTP 路由/,
  ]
  const hits: string[] = []
  for (const rel of statusDocs) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    for (const pat of forbiddenPatterns) {
      if (pat.test(text)) hits.push(`${rel} matched ${pat}`)
    }
  }
  assert.deepEqual(hits, [], `现状文档或架构图残留过时过程记录或已移除功能表述: ${hits.join('; ')}`)
})

test('repo-invariants: verification/ 禁止无参 new WorkspaceManager() 泄漏正式 worktrees 目录', () => {
  const hits: string[] = []
  for (const rel of walkFiles('verification', ['.ts', '.mjs'])) {
    if (rel === 'verification/repo-invariants.test.ts') continue
    const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (/new\s+WorkspaceManager\s*\(\s*\)/.test(lines[i]!)) {
        hits.push(`${rel}:${i + 1}`)
      }
    }
  }
  assert.deepEqual(hits, [], `发现未隔离 paths 的 new WorkspaceManager(): ${hits.join(', ')}`)
})

test('repo-invariants: verification/e2e.ts 必须覆盖全部 verification/*.test.ts 文件', () => {
  const e2eText = readFileSync(join(REPO_ROOT, 'verification/e2e.ts'), 'utf8')
  const testFiles = readdirSync(join(REPO_ROOT, 'verification'))
    .filter(name => name.endsWith('.test.ts'))
    .sort()
  const missing = testFiles.filter(name => !e2eText.includes(`./${name}`))
  assert.deepEqual(missing, [], `以下测试文件未在 verification/e2e.ts 中注册，会被全量回归漏跑: ${missing.join(', ')}`)
})

test('repo-invariants: 禁止脚本扁平读取 doctor JSON 嵌套字段', () => {
  const scriptFiles = [
    ...walkFiles('.agents/skills/verify-super-agent/scripts', ['.mjs']),
    ...walkFiles('scripts', ['.mjs']),
  ]
  const hits: string[] = []
  for (const rel of scriptFiles) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    if (/(?<!\.daemon\??)\.versionSkew\b/.test(text)) hits.push(`${rel}: 扁平访问 .versionSkew（必须经 .daemon.versionSkew）`)
    if (/(?<!\.hooks\??)\.hookTargetSkew\b/.test(text)) hits.push(`${rel}: 扁平访问 .hookTargetSkew（必须经 .hooks.hookTargetSkew）`)
  }
  assert.deepEqual(hits, [], `发现 doctor JSON 契约层级错位: ${hits.join('; ')}`)
})

test('repo-invariants: 禁止 delivery-truth 与 canary 回退 Fail-Open 写法', () => {
  const dt = readFileSync(join(REPO_ROOT, 'src/delivery-truth.ts'), 'utf8')
  const cn = readFileSync(join(REPO_ROOT, 'src/canary.ts'), 'utf8')
  assert.ok(!/reportAccepted\s*===\s*false/.test(dt), 'delivery-truth.ts 禁止回退黑名单 reportAccepted === false')
  assert.ok(!/localDelivery\.merged\s*===\s*false\s*\?\s*'committed_unmerged'\s*:\s*'delivered'/.test(dt), 'delivery-truth.ts 禁止缺失 merged 默认判 delivered')
  assert.ok(!/pendingRemaining\s*>\s*0/.test(cn), 'canary.ts 禁止回退 pendingRemaining > 0 漏判 -1 查询失败')
})

test('repo-invariants: 形式化不变量条数与 SKILL.md 及 IMPLEMENTATION-STATUS.md 一致', () => {
  const invSrc = readFileSync(join(REPO_ROOT, '.agents/skills/verify-formal-super-agent/scripts/check-invariants.ts'), 'utf8')
  const emitMatch = /invariants:\s*\{([^}]+)\}/.exec(invSrc)
  assert.ok(emitMatch, 'check-invariants.ts 缺少 invariants 输出对象')
  const count = emitMatch[1]!.split(',').map(s => s.trim()).filter(Boolean).length
  const skillText = readFileSync(join(REPO_ROOT, '.agents/skills/verify-formal-super-agent/SKILL.md'), 'utf8')
  const statusText = readFileSync(join(REPO_ROOT, 'docs/IMPLEMENTATION-STATUS.md'), 'utf8')
  const skillMatch = /验证\s+(\d+)\s+条高危不变量/.exec(skillText)
  const statusMatch = /覆盖\s+(\d+)\s+项核心不变量/.exec(statusText)
  assert.equal(Number(skillMatch?.[1]), count, `SKILL.md 声明不变量条数 (${skillMatch?.[1]}) 与实际 (${count}) 不一致`)
  assert.equal(Number(statusMatch?.[1]), count, `IMPLEMENTATION-STATUS.md 声明不变量条数 (${statusMatch?.[1]}) 与实际 (${count}) 不一致`)
})

test('repo-invariants: 真库 SQLite AST 编译守卫与只读连接 busy_timeout 检查', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sa-sql-guard-'))
  const dbPath = join(tmp, 'schema.sqlite')
  const domain = new Domain({ dbPath })
  domain.close()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const schemaCols = new Map<string, Set<string>>()
    for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sa_%'").all() as Array<{ name: string }>) {
      const cols = new Set((db.prepare(`PRAGMA table_info(${row.name})`).all() as Array<{ name: string }>).map(c => c.name))
      schemaCols.set(row.name, cols)
    }
    const scanFiles = [
      ...walkFiles('src', ['.ts']).filter(p => p !== 'src/store.ts'),
      ...walkFiles('.agents/skills', ['.ts', '.mjs']),
    ]
    const saRe = /\bsa_(?:aggregate|ticket_index|worker_handle|attention|outbox|lease|router_session)\b/
    const errors: string[] = []
    const normalizeSql = (raw: string): string => raw
      .replace(/'\$\{[^}]+\}'/g, "'x'")
      .replace(/WHERE\s+\$\{[^}]+\}/gi, 'WHERE 1=1')
      .replace(/\$\{(?:extra|has|ticketWhere)[^}]*\}/g, '')
      .replace(/\$\{[^}]+\}/g, "'x'")
      .replace(/\?(\d+)/g, '?')
    for (const rel of scanFiles) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8')
      if (rel.startsWith('src/') && /new\s+DatabaseSync\([^)]*readOnly:\s*true/.test(src)) {
        if (!/busy_timeout|\btimeout\s*:/.test(src)) errors.push(`${rel}: 只读 DatabaseSync 缺少 busy_timeout 或 timeout`)
      }
      if (!saRe.test(src)) continue
      for (const m of src.matchAll(/\b(?:prepare|queryDbJson)\(\s*(?:[^,)]*,\s*)?([`'"])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
        const raw = m[2]!
        if (!saRe.test(raw) || (!/^\s*(?:SELECT|UPDATE|DELETE|INSERT|PRAGMA)\b/i.test(raw))) continue
        const sql = normalizeSql(raw)
        try {
          db.prepare(sql)
        } catch (err) {
          errors.push(`${rel}: SQL 编译失败 (${err instanceof Error ? err.message : String(err)}) => ${sql.slice(0, 120)}`)
        }
      }
      for (const pm of src.matchAll(/PRAGMA table_info\((sa_\w+)\)/g)) {
        const tbl = pm[1]!
        if (!schemaCols.has(tbl)) errors.push(`${rel}: PRAGMA 引用了不存在的表 ${tbl}`)
      }
      if (rel === 'src/report.ts') {
        const attCols = schemaCols.get('sa_attention')!
        if (!attCols.has('response_json')) errors.push('src/report.ts: 真库 sa_attention 缺少 response_json')
      }
    }
    assert.deepEqual(errors, [], `真库 SQLite AST 编译守卫失败:\n${errors.join('\n')}`)
  } finally {
    db.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('repo-invariants: 业务层 completed 消费端必须显式核对 deliveryStage 与跨进程 CLI 契约绑定', () => {
  const excluded = new Set([
    'src/inbox.ts',
    'src/window-session-ledger.ts',
    'src/watchdog.ts',
    'src/independent-watchdog.ts',
  ])
  const missingStage: string[] = []
  for (const rel of walkFiles('src', ['.ts'])) {
    if (rel.startsWith('src/adapters/') || excluded.has(rel)) continue
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    if (/\.status\s*(?:===|!==)\s*'completed'|\bstatus\s*(?:===|!==)\s*'completed'/.test(text)) {
      if (!/(?:deliveryStage|computeDeliveryStage|deriveCompletedDeliveryStage|isAncestorCommit)/.test(text)) {
        missingStage.push(rel)
      }
    }
  }
  assert.deepEqual(missingStage, [], `以下业务文件判断了 completed 却未消费 deliveryStage: ${missingStage.join(', ')}`)

  const tsconfig = JSON.parse(readFileSync(join(REPO_ROOT, 'tsconfig.json'), 'utf8')) as {
    compilerOptions?: { allowJs?: boolean }
    include?: string[]
  }
  assert.equal(tsconfig.compilerOptions?.allowJs, true, 'tsconfig.json 必须启用 allowJs 以纳管校验脚本')
  for (const req of ['.agents/skills/**/*.ts', '.agents/skills/verify-super-agent/scripts/doctor.mjs', '.agents/skills/verify-super-agent/scripts/verify-release-canary.mjs']) {
    assert.ok(tsconfig.include?.includes(req), `tsconfig.json include 缺少 ${req}`)
  }
  for (const script of [
    '.agents/skills/verify-super-agent/scripts/doctor.mjs',
    '.agents/skills/verify-super-agent/scripts/verify-release-canary.mjs',
    '.agents/skills/verify-super-agent/scripts/run-scenario.mjs',
  ]) {
    const content = readFileSync(join(REPO_ROOT, script), 'utf8')
    assert.ok(content.includes('src/cli-contracts.ts'), `${script} 必须导入共享契约 src/cli-contracts.ts`)
  }
})
