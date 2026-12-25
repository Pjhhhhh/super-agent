#!/usr/bin/env node
/** @author Pjh */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function parseRootArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) return resolve(argv[i + 1])
    if (argv[i].startsWith('--root=')) return resolve(argv[i].slice('--root='.length))
  }
  return resolve(import.meta.dirname, '..')
}

const REPO_ROOT = parseRootArg(process.argv.slice(2))
const SRC_BIN_COMMENT_MAX = 35
const VERIFICATION_COMMENT_MAX = 22
const NEW_SRC_FILE_LINE_MAX = 600
const LEGACY_BATCH_RE = /^(?:w\d+|r\d+|f\d+|p\d+|l\d+)-/
const SUPPRESSION_RE = /@ts-ignore|@ts-expect-error|eslint-disable|biome-ignore/
const ANY_RE = /:\s*any\b|\bas\s+any\b/g

const STORE_SAVEDOC_ALLOWLIST = new Map([
  ['verification/agy-app-approval.test.ts', 1],
  ['verification/assignment-policy.test.ts', 2],
  ['verification/crash-matrix.test.ts', 3],
  ['verification/e2e.ts', 2],
  ['verification/f1-f5-core.test.ts', 4],
  ['verification/l0-worktree-and-review-removal.test.ts', 1],
  ['verification/p01-safe-reconcile.test.ts', 2],
  ['verification/p02-backup-cleanup.test.ts', 1],
  ['verification/r1-remediation.test.ts', 3],
  ['verification/r3-remediation.test.ts', 3],
  ['verification/w1-decouple.test.ts', 1],
  ['verification/w1-w4-audit-e2e.test.ts', 1],
  ['verification/w4-interactive.test.ts', 1],
])

const VERIFICATION_ANY_ALLOWLIST = new Map([
  ['verification/auto-route-and-session-usage.test.ts', 7],
  ['verification/foreground.test.ts', 5],
  ['verification/memory-and-watchdog-deep.test.ts', 9],
  ['verification/observer-panel.test.ts', 5],
  ['verification/perf-and-compact.test.ts', 5],
  ['verification/r1-remediation.test.ts', 2],
  ['verification/r2-core-interaction.test.ts', 5],
  ['verification/review-hardening.test.ts', 2],
  ['verification/tri-surface-matrix.test.ts', 1],
  ['verification/w1-w5-repair.test.ts', 2],
])

const SRC_FILE_LINE_ALLOWLIST = new Map([
  ['src/adapters/agy-cli.ts', 1971],
  ['src/adapters/codex-app-server.ts', 2034],
  ['src/assignment-supervisor.ts', 820],
  ['src/cli.ts', 2881],
  ['src/contracts.ts', 1400],
  ['src/domain.ts', 9285],
  ['src/forge-channel.ts', 1483],
  ['src/http-mcp.ts', 5214],
  ['src/input-evidence.ts', 729],
  ['src/model-proof.ts', 952],
  ['src/outbox-relay.ts', 872],
  ['src/panel.ts', 2362],
  ['src/resident-router.ts', 2764],
  ['src/store.ts', 1200],
  ['src/watchdog-semantic.ts', 1050],
  ['src/watchdog.ts', 1030],
  ['src/workspace-guard.ts', 2204],
  ['src/workspace-manager.ts', 1240],
])

const LEGACY_BATCH_TEST_ALLOWLIST = new Set([
  'f1-f5-core.test.ts',
  'f6-model-proof-and-accounting.test.ts',
  'f7-tuning-and-subagent.test.ts',
  'l0-worktree-and-review-removal.test.ts',
  'l1-resident-router-c01-c10.test.ts',
  'p01-safe-reconcile.test.ts',
  'p02-backup-cleanup.test.ts',
  'r1-remediation.test.ts',
  'r2-core-interaction.test.ts',
  'r3-remediation.test.ts',
  'w1-decouple.test.ts',
  'w1-w4-audit-e2e.test.ts',
  'w1-w5-repair.test.ts',
  'w2-verification.test.ts',
  'w3-execution.test.ts',
  'w4-interactive.test.ts',
  'w5-continuity-and-acceptance.test.ts',
])

const errors = []

function walkFiles(dir, exts) {
  const full = join(REPO_ROOT, dir)
  if (!existsSync(full)) return []
  const out = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = join(dir, entry.name).replaceAll('\\', '/')
    if (entry.isDirectory()) {
      if (entry.name === 'fixtures') continue
      out.push(...walkFiles(rel, exts))
    } else if (exts.some(ext => rel.endsWith(ext))) {
      out.push(rel)
    }
  }
  return out.sort()
}

function checkVendorImmutable() {
  if (!existsSync(join(REPO_ROOT, '.git')) || !existsSync(join(REPO_ROOT, 'vendor/deepseek/core'))) return
  try {
    const out = execFileSync('git', ['-C', REPO_ROOT, 'status', '--porcelain', '--', 'vendor/deepseek/core/'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim()
    if (out) {
      errors.push(`禁止修改 vendor/deepseek/core/:\n${out}`)
    }
  } catch (err) {
    errors.push(`检查 vendor/deepseek/core/ 失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function scanCommentsAndSuppressions(files) {
  let commentLines = 0
  const suppressions = []
  for (const rel of files) {
    const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
    let inBlock = false
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]
      const trimmed = raw.trim()
      if (rel !== 'verification/repo-invariants.test.ts' && SUPPRESSION_RE.test(trimmed)) {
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

function checkCommentsAndSuppressions() {
  const srcBin = scanCommentsAndSuppressions([...walkFiles('src', ['.ts']), ...walkFiles('bin', ['.mjs'])])
  for (const hit of srcBin.suppressions) {
    errors.push(`src/bin 禁止抑制注释: ${hit}`)
  }
  if (srcBin.commentLines > SRC_BIN_COMMENT_MAX) {
    errors.push(`src/bin 注释行数 (${srcBin.commentLines}) 超过棘轮上限 (${SRC_BIN_COMMENT_MAX})`)
  }
  const ver = scanCommentsAndSuppressions(walkFiles('verification', ['.ts', '.mjs']))
  for (const hit of ver.suppressions) {
    errors.push(`verification 禁止抑制注释: ${hit}`)
  }
  if (ver.commentLines > VERIFICATION_COMMENT_MAX) {
    errors.push(`verification 注释行数 (${ver.commentLines}) 超过棘轮上限 (${VERIFICATION_COMMENT_MAX})`)
  }
}

function checkStoreSaveDocAndAny() {
  for (const rel of [...walkFiles('src', ['.ts']), ...walkFiles('bin', ['.mjs'])]) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const hits = text.match(ANY_RE)?.length ?? 0
    if (hits > 0) errors.push(`${rel} 禁止使用 any（命中 ${hits} 处）`)
  }
  for (const rel of walkFiles('verification', ['.ts', '.mjs'])) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const saveHits = text.match(/\bstore\.saveDoc\(/g)?.length ?? 0
    const saveAllowed = STORE_SAVEDOC_ALLOWLIST.get(rel) ?? 0
    if (saveHits > saveAllowed) {
      errors.push(`${rel} 新增 store.saveDoc( 跳过真实入口（当前 ${saveHits} > 基线 ${saveAllowed}）`)
    }
    const anyHits = text.match(ANY_RE)?.length ?? 0
    const anyAllowed = VERIFICATION_ANY_ALLOWLIST.get(rel) ?? 0
    if (anyHits > anyAllowed) {
      errors.push(`${rel} 新增 any（当前 ${anyHits} > 基线 ${anyAllowed}）`)
    }
  }
}

function checkSrcFileSizesAndTestNames() {
  for (const rel of walkFiles('src', ['.ts'])) {
    const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
    const lineCount = lines.at(-1) === '' ? lines.length - 1 : lines.length
    const allowed = SRC_FILE_LINE_ALLOWLIST.get(rel) ?? NEW_SRC_FILE_LINE_MAX
    if (lineCount > allowed) {
      errors.push(`${rel} 行数 (${lineCount}) 超过体积棘轮上限 (${allowed})`)
    }
  }
  const verDir = join(REPO_ROOT, 'verification')
  if (existsSync(verDir)) {
    for (const entry of readdirSync(verDir, { withFileTypes: true })) {
      if (entry.isFile() && LEGACY_BATCH_RE.test(entry.name) && !LEGACY_BATCH_TEST_ALLOWLIST.has(entry.name)) {
        errors.push(`verification/${entry.name} 禁止新增波次/修补单前缀测试，请按功能域命名`)
      }
    }
  }
}

function checkDocsAndAssets() {
  const docs = ['README.md', 'AGENTS.md', 'GLOSSARY.md', ...walkFiles('docs', ['.md']).filter(p => !p.startsWith('docs/research/'))]
    .filter(rel => existsSync(join(REPO_ROOT, rel)))
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g
  for (const rel of docs) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const baseDir = dirname(join(REPO_ROOT, rel))
    for (const match of text.matchAll(linkRe)) {
      const target = match[1].trim()
      if (!target || target.startsWith('#') || /^(?:https?:|mailto:|ui:\/\/)/i.test(target)) continue
      const cleanPath = target.split('#')[0].split('?')[0]
      if (cleanPath && !existsSync(resolve(baseDir, cleanPath))) {
        errors.push(`文档断链: ${rel} -> ${target}`)
      }
    }
  }
  for (const asset of ['docs/assets/architecture.svg', 'docs/assets/architecture.html']) {
    const full = join(REPO_ROOT, asset)
    if (existsSync(join(REPO_ROOT, 'docs/assets')) && (!existsSync(full) || statSync(full).size === 0)) {
      errors.push(`架构图资产缺失或为空: ${asset}`)
    }
  }
}

checkVendorImmutable()
checkCommentsAndSuppressions()
checkStoreSaveDocAndAny()
checkSrcFileSizesAndTestNames()
checkDocsAndAssets()

if (errors.length > 0) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log('lint-guard PASS')
