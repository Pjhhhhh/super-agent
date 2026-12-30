/** @author Pjh */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const fixtureDir = 'verification/fixtures/isolation'

/** 通过真实入口 `node verification/isolated.mjs <entry>` 运行，HOME 指向伪造的“正式”目录。 */
function runIsolated(entry: string, options: { daemonAlive: boolean }) {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'sa-isolation-guard-')))
  const officialHome = join(fakeHome, '.local', 'state', 'super-agent')
  try {
    mkdirSync(officialHome, { recursive: true, mode: 0o700 })
    mkdirSync(join(fakeHome, '.Trash'), { mode: 0o700 })
    writeFileSync(join(officialHome, 'state.sqlite'), 'official')
    if (options.daemonAlive) writeFileSync(join(officialHome, 'daemon.json'), JSON.stringify({ pid: process.pid }))
    const run = spawnSync(process.execPath, ['verification/isolated.mjs', `${fixtureDir}/${entry}`], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, HOME: fakeHome },
      encoding: 'utf8',
      timeout: 120_000,
    })
    return { status: run.status, output: `${run.stdout}\n${run.stderr}` }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
}

test('隔离门禁：正式守护进程常驻并自行写库时，隔离回归不再误报', () => {
  const run = runIsolated('touch-official-db.mjs', { daemonAlive: true })
  assert.equal(run.status, 0, run.output)
  assert.match(run.output, /正式守护进程运行中（PID \d+）/)
})

test('隔离门禁：没有守护进程时，正式库被改动仍然判失败', () => {
  const run = runIsolated('touch-official-db.mjs', { daemonAlive: false })
  assert.notEqual(run.status, 0, run.output)
  assert.match(run.output, /检测到正式 state\.sqlite 在隔离测试期间被修改/)
})

test('隔离门禁：守护进程常驻时，测试访问真实正式目录仍被进程内守卫拦下', () => {
  const run = runIsolated('resolve-official-home.mjs', { daemonAlive: true })
  assert.notEqual(run.status, 0, run.output)
  assert.match(run.output, /隔离测试禁止访问正式 SUPER_AGENT_HOME/)
})
