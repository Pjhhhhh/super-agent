import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
