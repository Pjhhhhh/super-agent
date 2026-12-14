/** @author Pjh */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const SRC_BIN_COMMENT_RATCHET_MAX = 53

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
      if (/@ts-ignore|@ts-expect-error|eslint-disable/.test(trimmed)) {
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

test('repo-invariants: src 与 bin 零抑制注释且注释行数不超过单向收紧基线', () => {
  const files = [...walkFiles('src', ['.ts']), ...walkFiles('bin', ['.mjs'])]
  const { commentLines, suppressions } = countCommentsAndSuppressions(files)
  assert.deepEqual(
    suppressions,
    [],
    `发现被禁止的抑制注释，请修复根因并删除抑制: ${suppressions.join('; ')}`,
  )
  assert.ok(
    commentLines <= SRC_BIN_COMMENT_RATCHET_MAX,
    `src/ 与 bin/ 注释行数 (${commentLines}) 超过单向收紧基线 (${SRC_BIN_COMMENT_RATCHET_MAX})；` +
      '请删除多余注释或重命名/提炼函数使代码自明，若净减少可下调 SRC_BIN_COMMENT_RATCHET_MAX。',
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

  for (const asset of ['docs/assets/architecture.svg', 'docs/assets/architecture.html']) {
    const full = join(REPO_ROOT, asset)
    assert.ok(existsSync(full), `缺少架构图资产: ${asset}`)
    assert.ok(statSync(full).size > 0, `架构图资产为空: ${asset}`)
  }

  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
  const treeBlockMatch = /```text\n([\s\S]*?)```/.exec(readme)
  if (treeBlockMatch) {
    const refs = [...treeBlockMatch[1]!.matchAll(/(?:src|docs)\/[a-zA-Z0-9_./-]+/g)].map(m => m[0])
    for (const ref of refs) {
      const clean = ref.replace(/\*.*$/, '')
      assert.ok(existsSync(join(REPO_ROOT, clean)), `README 仓库结构引用的路径不存在: ${ref}`)
    }
  }
})

test('repo-invariants: 正式现状文档不包含已过时分支或波次过程残留', () => {
  const statusDocs = [
    'README.md',
    'AGENTS.md',
    'docs/ARCHITECTURE.md',
    'docs/IMPLEMENTATION-STATUS.md',
    'docs/ASSIGNMENT-POLICY.md',
    'docs/LOCAL-RELIABILITY-PLAN.md',
  ]
  const forbiddenPatterns = [/Wave 6/i, /\.scratch\/sa-full\b/, /\bfeat\/sa-full-local\b/, /技能可用性/]
  const hits: string[] = []
  for (const rel of statusDocs) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    for (const pat of forbiddenPatterns) {
      if (pat.test(text)) hits.push(`${rel} matched ${pat}`)
    }
  }
  assert.deepEqual(hits, [], `现状文档残留过时过程记录: ${hits.join('; ')}`)
})
