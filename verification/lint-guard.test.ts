import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const GUARD_SCRIPT = join(REPO_ROOT, 'scripts', 'lint-guard.mjs')
const SAVE_DOC_CALL = ['store', '.saveDoc('].join('')
const TS_SUPPRESS_LINE = ['// ', '@ts-', 'ignore'].join('')

function runGuard(rootDir: string) {
  return spawnSync(process.execPath, [GUARD_SCRIPT, '--root', rootDir], { encoding: 'utf8' })
}

function withTempFixture(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'sa-lint-guard-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'bin'), { recursive: true })
    mkdirSync(join(root, 'verification'), { recursive: true })
    writeFileSync(join(root, 'src', 'ok.ts'), 'export const ok = 1\n')
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('lint-guard: 当前仓库基线检查通过', () => {
  const res = runGuard(REPO_ROOT)
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /lint-guard PASS/)
})

test('lint-guard: 拦截新增波次命名测试', () => {
  withTempFixture(root => {
    writeFileSync(join(root, 'verification', 'w99-bad.test.ts'), 'export const x = 1\n')
    const res = runGuard(root)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /禁止新增波次\/修补单前缀测试/)
  })
})

test('lint-guard: 拦截新增测试直调持久层写入', () => {
  withTempFixture(root => {
    writeFileSync(join(root, 'verification', 'bad-entry.test.ts'), `${SAVE_DOC_CALL}{})\n`)
    const res = runGuard(root)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /新增 store\.saveDoc\(/)
  })
})

test('lint-guard: 拦截 src 新增超 600 行文件与宽泛类型', () => {
  withTempFixture(root => {
    const anyDecl = ['export const v: ', 'any', ' = 1\n'].join('')
    writeFileSync(join(root, 'src', 'huge.ts'), 'export const a = 1\n'.repeat(601))
    writeFileSync(join(root, 'src', 'loose.ts'), anyDecl)
    const res = runGuard(root)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /超过体积棘轮上限/)
    assert.match(res.stderr, /禁止使用 any/)
  })
})

test('lint-guard: 拦截源码类型抑制注释', () => {
  withTempFixture(root => {
    writeFileSync(join(root, 'src', 'sup.ts'), `${TS_SUPPRESS_LINE}\nexport const x = 1\n`)
    const res = runGuard(root)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /禁止抑制注释/)
  })
})

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function runGuardRatchet(rootDir: string) {
  return spawnSync(process.execPath, [GUARD_SCRIPT, '--root', rootDir, '--check-allowlist-ratchet'], {
    encoding: 'utf8',
  })
}

test('lint-guard: 棘轮检查拦截上调上限与新增豁免文件并放行下调与删除', () => {
  withTempFixture(root => {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    const targetGuard = join(root, 'scripts', 'lint-guard.mjs')
    copyFileSync(GUARD_SCRIPT, targetGuard)
    const original = readFileSync(targetGuard, 'utf8')
    const baseGuard = original.replace(
      /const SRC_FILE_LINE_ALLOWLIST = new Map\(\[[\s\S]*?\]\)/,
      `const SRC_FILE_LINE_ALLOWLIST = new Map([\n  ['src/ok.ts', 10],\n  ['src/old.ts', 20],\n])`,
    )
    writeFileSync(targetGuard, baseGuard)
    git(root, 'init', '-b', 'main')
    git(root, 'add', 'scripts/lint-guard.mjs', 'src/ok.ts')
    git(root, 'commit', '-m', 'base')
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')

    const lowered = baseGuard.replace(
      `['src/ok.ts', 10],\n  ['src/old.ts', 20],`,
      `['src/ok.ts', 9],`,
    )
    writeFileSync(targetGuard, lowered)
    const okRes = runGuardRatchet(root)
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout)

    const raised = baseGuard.replace(`['src/ok.ts', 10]`, `['src/ok.ts', 11]`)
    writeFileSync(targetGuard, raised)
    const raisedRes = runGuardRatchet(root)
    assert.notEqual(raisedRes.status, 0)
    assert.match(raisedRes.stderr, /禁止上调上限 \(working tree\): src\/ok\.ts \(10 -> 11\)/)

    git(root, 'add', 'scripts/lint-guard.mjs')
    writeFileSync(targetGuard, baseGuard)
    const stagedRaisedRes = runGuardRatchet(root)
    assert.notEqual(stagedRaisedRes.status, 0)
    assert.match(stagedRaisedRes.stderr, /禁止上调上限 \(staged\): src\/ok\.ts \(10 -> 11\)/)

    git(root, 'reset', 'HEAD', '--', 'scripts/lint-guard.mjs')
    const added = baseGuard.replace(
      `['src/old.ts', 20],`,
      `['src/old.ts', 20],\n  ['src/new-huge.ts', 601],`,
    )
    writeFileSync(targetGuard, added)
    const addedRes = runGuardRatchet(root)
    assert.notEqual(addedRes.status, 0)
    assert.match(addedRes.stderr, /禁止新增豁免文件 \(working tree\): src\/new-huge\.ts \(601\)/)
  })
})
