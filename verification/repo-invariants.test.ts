/** @author Pjh */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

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
